import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventMessage } from "../src/events/messages";
import { encodeCursor } from "../src/events/history";
import { EVENTS_DLQ, EVENTS_QUEUE, publishEvents } from "../src/events/queue";
import { sign } from "../src/events/webhook";
import worker from "../src/index";
import { userState } from "../src/state/user-state-stub";
import type { TenantContext } from "../src/tenant/context";
import { tenantEnvelope } from "../src/tenant/keys";
import { rpc } from "./helpers";
import { captureQueue, deliverBatch, type Endpoint, fakeInternet, HOOK, orderEvent, record, SECRET } from "./event-helpers";
import { asOwnerFor } from "./pg";
import { addMember, type Company, removeMember } from "./report-helpers";

// Events from the outbox to the subscriber (step 15): subscribing and polling
// over MCP, publishing through the queue, and delivering by webhook. Events are
// recorded directly; test/event-outbox.test.ts covers the orders that cause them.

const id = crypto.randomUUID().slice(0, 8);
let count = 0;
/** A company of its own for each test, so no test sees another's events. */
const company = (): Company => ({ orgId: `ev-${id}-${++count}`, tier: "shared", database: "shared" });
const dedicated: Company = { orgId: `ev-d-${id}`, tier: "dedicated", database: "enterprise" };

beforeAll(() =>
  asOwnerFor(dedicated.orgId, (db) =>
    db.query("INSERT INTO public.tenants (org_id, tier, database_binding, reason) VALUES ($1, 'dedicated', 'HYPERDRIVE_ENTERPRISE', 'Event tests')", [
      dedicated.orgId,
    ]),
  ),
);

let net: Endpoint;
let queue: EventMessage[];
beforeEach(() => {
  net = fakeInternet();
  queue = captureQueue();
});
afterEach(() => vi.restoreAllMocks());

const webhook = (url = HOOK) => ({ mode: "webhook", url, secret: SECRET });
const subscribe = (who: TenantContext, params: Record<string, unknown> = {}) =>
  rpc(who, "events/subscribe", { name: "order.created", arguments: {}, delivery: webhook(), cursor: null, ...params });
async function subscribed(who: TenantContext, params?: Record<string, unknown>) {
  const { result, error } = await subscribe(who, params);
  expect(error).toBeUndefined();
  return result as { id: string; refreshBefore: string; cursor: string; truncated: boolean };
}
/** Takes every message waiting in the queue and gives them to the Worker, until none are left. */
async function drain() {
  const totals = { acked: 0, retried: 0 };
  while (queue.length > 0) {
    const { acked, retried } = await deliverBatch(EVENTS_QUEUE, queue.splice(0));
    totals.acked += acked;
    totals.retried += retried;
  }
  return totals;
}
const publish = (who: TenantContext) => publishEvents(tenantEnvelope(who));
/** Takes the waiting messages out of the queue. */
const take = () => queue.splice(0);

describe("finding out what events there are", () => {
  it("the server declares the extension, and the place ChatGPT looks", async () => {
    const { result } = await rpc(await addMember(company()), "server/discover");
    expect(result).toMatchObject({ capabilities: { events: {}, extensions: { "io.modelcontextprotocol/events": {}, "io.modelcontextprotocol/tasks": {} } } });
  });

  it("events/list describes both", async () => {
    const { result } = await rpc(await addMember(company()), "events/list");
    expect(result).toMatchObject({ resultType: "complete", events: [{ name: "order.created" }, { name: "sales.threshold_reached" }] });
  });
});

describe("events/subscribe", () => {
  it("checks the callback first, then says when to renew", async () => {
    const who = await addMember(company());
    const before = Date.now();
    const result = await subscribed(who);
    expect(result).toMatchObject({ resultType: "complete", id: expect.stringMatching(/^sub_[0-9a-f]{32}$/), truncated: false });
    const lasts = Date.parse(result.refreshBefore) - before;
    expect(lasts).toBeGreaterThan(23 * 60 * 60 * 1000);
    expect(lasts).toBeLessThanOrEqual(24 * 60 * 60 * 1000 + 60_000);
    expect(net.verifications).toHaveLength(1);
    // Again: the same subscription, and no second challenge.
    expect((await subscribed(who)).id).toBe(result.id);
    expect(net.verifications).toHaveLength(1);
  });

  it("never grants longer than asked for, or no end at all", async () => {
    const who = await addMember(company());
    const hour = await subscribed(who, { ttlMs: 3_600_000 });
    expect(Date.parse(hour.refreshBefore)).toBeLessThanOrEqual(Date.now() + 3_600_000);
    expect((await subscribed(who, { ttlMs: null })).refreshBefore).toEqual(expect.any(String));
  });

  it.each([
    ["an event that doesn't exist", { name: "order.deleted" }, -32023],
    ["a filter it doesn't know", { arguments: { minTotal: 5 } }, -32602],
    ["push delivery", { delivery: { mode: "push" } }, -32026],
    ["plain http", { delivery: webhook("http://hooks.example.test/") }, -32602],
    ["an address inside the network", { delivery: webhook("https://169.254.169.254/latest/meta-data") }, -32602],
    ["a host nobody approved", { delivery: webhook("https://hooks.evil.test/") }, -32602],
    ["a weak secret", { delivery: { ...webhook(), secret: "whsec_c2hvcnQ=" } }, -32602],
  ])("refuses %s, and sends nothing", async (_what, params, code) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const who = await addMember(company());
    expect((await subscribe(who, params)).error).toMatchObject({ code });
    expect([...net.verifications, ...net.received]).toEqual([]);
    expect(await userState(who).oldestSeen(tenantEnvelope(who))).toBeNull();
  });

  it("refuses an endpoint that doesn't repeat the challenge, or an approved host that now points inside", async () => {
    const who = await addMember(company());
    net.echo = () => new Response("OK");
    expect((await subscribe(who)).error).toMatchObject({ code: -32027, data: { reason: "challenge_failed" } });
    net.addresses = ["10.0.0.7"];
    expect((await subscribe(who)).error).toMatchObject({ code: -32027, data: { reason: "connection_refused" } });
    expect(net.verifications).toHaveLength(1); // nothing was sent to 10.0.0.7
    expect(await userState(who).oldestSeen(tenantEnvelope(who))).toBeNull();
  });

  it("sends what happened after the cursor it's given", async () => {
    const c = company();
    const who = await addMember(c);
    for (const total of [100, 200, 300]) await record(c, orderEvent(total));
    await subscribed(who, { cursor: encodeCursor(1) });
    await drain();
    expect(net.received.map((r) => (r.body.data as { total: number }).total).sort()).toEqual([200, 300]);
  });
});

describe("delivering", () => {
  it("sends the event, signed, and nothing about the company or who caused it", async () => {
    const c = company();
    const who = await addMember(c);
    const { id: subscription } = await subscribed(who);
    await drain();
    const event = orderEvent(4200);
    await record(c, event);
    await publish(who);
    await drain();

    expect(net.received).toHaveLength(1);
    const [request] = net.received;
    expect(request!.body).toEqual({
      eventId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      name: "order.created",
      timestamp: expect.stringMatching(/Z$/),
      data: event.data,
      cursor: encodeCursor(0),
    });
    for (const secretThing of [c.orgId, who.userId, "the-seller", SECRET]) expect(request!.text).not.toContain(secretThing);
    expect(request!.headers.get("x-mcp-subscription-id")).toBe(subscription);
    const webhookId = request!.headers.get("webhook-id")!;
    expect(webhookId).toMatch(/^msg_[0-9a-f]{32}$/);
    expect(request!.headers.get("webhook-signature")).toBe(await sign(SECRET, webhookId, Number(request!.headers.get("webhook-timestamp")), request!.text));
  });

  it("puts no payload, URL or secret in the queue, and the company's envelope on every message", async () => {
    const c = company();
    const who = await addMember(c);
    await subscribed(who);
    await record(c, orderEvent(4200, "Secret Shop"));
    await publish(who);
    const publishes = take();
    await deliverBatch(EVENTS_QUEUE, publishes);
    const messages = [...publishes, ...take()];
    expect(messages.map((m) => m.kind)).toContain("deliver");
    for (const message of messages) expect(message.tenant).toMatchObject({ orgId: c.orgId, requestId: expect.any(String) });
    for (const hidden of ["Secret Shop", "4200", "hooks.", "whsec_"]) expect(JSON.stringify(messages)).not.toContain(hidden);
  });

  it("reaches every subscriber in the company, whoever caused the event", async () => {
    const c = company();
    const people = await Promise.all([addMember(c), addMember(c, "admin"), addMember(c)]);
    await subscribed(people[0]!, { delivery: webhook(`${HOOK}/0`) });
    await subscribed(people[1]!, { delivery: webhook(`${HOOK}/1`) });
    await drain();
    await record(c, orderEvent(10));
    await publish(people[2]!);
    await drain();
    expect(net.received.map((r) => r.url).sort()).toEqual([`${HOOK}/0`, `${HOOK}/1`]);
  });

  it("finds a dedicated company's events in its own database", async () => {
    const who = await addMember(dedicated);
    await subscribed(who);
    await record(dedicated, orderEvent(77));
    await publish(who);
    await drain();
    expect(net.received).toHaveLength(1);
  });

  it("gives ChatGPT the event's ID as the webhook-id, as its draft needs", async () => {
    const c = company();
    const who: TenantContext = { ...(await addMember(c)), clientId: "https://chatgpt.com/oauth/client.json" };
    net.echo = () => new Response("no");
    expect((await subscribe(who)).error).toMatchObject({ code: -32015 });
    net.echo = (challenge) => Response.json({ challenge });
    await subscribed(who, { delivery: webhook("https://hooks.chatgpt.com/x") });
    await record(c, orderEvent(10));
    await publish(who);
    await drain();
    expect(net.received[0]!.headers.get("webhook-id")).toBe(net.received[0]!.body.eventId);
    expect((await rpc(who, "events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url: "https://hooks.chatgpt.com/never" } })).error).toBeUndefined();
  });
});

describe("one company never reaches another", () => {
  it("an event goes only to its own company's subscribers", async () => {
    const [a, b] = [company(), company()];
    const [inA, inB] = [await addMember(a), await addMember(b)];
    await subscribed(inA, { delivery: webhook(`${HOOK}/a`) });
    await subscribed(inB, { delivery: webhook(`${HOOK}/b`) });
    await drain();
    await record(a, orderEvent(1, "Only In A"));
    await record(b, orderEvent(2, "Only In B"));
    await publish(inA);
    await drain();
    expect(net.received.map((r) => r.url)).toEqual([`${HOOK}/a`]);
    expect(net.received[0]!.text).not.toContain("Only In B");
  });

  it("the same person in two companies hears each one's events on its own subscription", async () => {
    const [a, b] = [company(), company()];
    const inA = await addMember(a);
    const inB = { ...(await addMember(b)), userId: inA.userId };
    await env.AUTH_DB.prepare(`update "member" set "userId" = ? where "organizationId" = ?`).bind(inA.userId, b.orgId).run();
    const first = await subscribed(inA);
    const second = await subscribed(inB);
    expect(second.id).not.toBe(first.id); // the same URL and filters, but another company
    await drain();
    await record(b, orderEvent(2));
    await publish(inB);
    await drain();
    expect(net.received.map((r) => r.headers.get("x-mcp-subscription-id"))).toEqual([second.id]);
  });

  it("a delivery message naming another company, or a colleague, sends nothing", async () => {
    const [a, b] = [company(), company()];
    const inA = await addMember(a);
    const colleague = await addMember(a);
    const inB = await addMember(b);
    const { id: subscriptionId } = await subscribed(inA);
    await record(a, orderEvent(1));
    await record(b, orderEvent(2));
    await publish(inA);
    await deliverBatch(EVENTS_QUEUE, take());
    const real = take().find((m) => m.kind === "deliver")!;
    expect(real).toMatchObject({ subscriptionId });
    await deliverBatch(EVENTS_QUEUE, [
      { ...real, tenant: tenantEnvelope(inB) },
      { ...real, tenant: tenantEnvelope(colleague) },
      { ...real, tenant: { ...tenantEnvelope(inB), userId: inA.userId } },
    ]);
    expect(net.received).toEqual([]);
  });

  it("events/poll shows the caller's own company, whatever cursor it's given", async () => {
    const [a, b] = [company(), company()];
    const inB = await addMember(b);
    await record(a, orderEvent(1, "Only In A"));
    await record(b, orderEvent(2, "Only In B"));
    const { result } = await rpc(inB, "events/poll", { name: "order.created", arguments: {}, cursor: encodeCursor(0), org_id: a.orgId });
    expect(JSON.stringify(result)).toContain("Only In B");
    expect(JSON.stringify(result)).not.toContain("Only In A");
  });

  it("someone removed before an event is published, or before it's delivered, gets nothing", async () => {
    const c = company();
    const [stays, leaves] = [await addMember(c), await addMember(c)];
    await subscribed(stays, { delivery: webhook(`${HOOK}/stays`) });
    await subscribed(leaves, { delivery: webhook(`${HOOK}/leaves`) });
    await drain();
    await record(c, orderEvent(1));
    await publish(stays);
    await deliverBatch(EVENTS_QUEUE, take()); // both deliveries are queued...
    await removeMember(leaves); // ...and then they're removed
    await drain();
    expect(net.received.map((r) => r.url)).toEqual([`${HOOK}/stays`]);
    // Their subscription is gone, so being invited back doesn't start it again.
    expect(await userState(leaves).oldestSeen(tenantEnvelope(leaves))).toBeNull();

    await record(c, orderEvent(2));
    await publish(stays);
    await drain();
    expect(net.received.map((r) => r.url)).toEqual([`${HOOK}/stays`, `${HOOK}/stays`]);
  });
});

describe("list_recent_events, the fallback", () => {
  type Listed = { events: Array<{ eventId: string; name: string; data: Record<string, unknown> }>; cursor: string; has_more: boolean; may_have_missed: boolean };
  const list = async (who: TenantContext, args: Record<string, unknown> = {}) => {
    const { result } = await rpc(who, "tools/call", { name: "list_recent_events", arguments: args });
    expect(result!.isError).toBeFalsy();
    return result as { structuredContent: Listed; content: Array<{ text: string }> };
  };

  it("never shows one company another's events, whatever it's asked", async () => {
    const [a, b] = [company(), company()];
    const inA = await addMember(a, "admin");
    const inB = await addMember(b);
    for (let i = 0; i < 3; i++) await record(a, orderEvent(1, "Only In A"));
    await record(b, orderEvent(2, "Only In B"));
    const cursorFromA = (await list(inA)).structuredContent.cursor;
    for (const args of [{}, { after: encodeCursor(0) }, { after: cursorFromA }, { name: "order.created", limit: 50 }]) {
      const result = await list(inB, args);
      expect(JSON.stringify(result), JSON.stringify(args)).not.toContain("Only In A");
      expect(JSON.stringify(result)).not.toContain(a.orgId);
    }
    // Step 16: inputs are strict, so naming a company is refused.
    const named = await rpc(inB, "tools/call", { name: "list_recent_events", arguments: { org_id: a.orgId, after: encodeCursor(0) } });
    expect(named.result!.isError).toBe(true);
    expect(JSON.stringify(named.result)).not.toContain("Only In A");
    expect((await list(inB)).content[0]!.text).toContain("Only In B");
    // The same person, connected to the other company, sees that one's instead.
    expect((await list({ ...inB, orgId: a.orgId })).structuredContent.events).toHaveLength(3);
  });

  it("gives the newest events oldest first, then only what's new", async () => {
    const c = company();
    const who = await addMember(c);
    expect((await list(who)).content[0]!.text).toContain("No events in the past 7 days.");
    for (let total = 1; total <= 12; total++) await record(c, orderEvent(total));
    await record(c, { name: "sales.threshold_reached", subject: "2026-12:70", data: { month: "2026-12", total: 78, threshold: 70 } });
    const totals = (r: { structuredContent: Listed }) => r.structuredContent.events.map((e) => e.data.total);

    const newest = await list(who, { limit: 3 });
    expect(totals(newest)).toEqual([11, 12, 78]);
    expect(totals(await list(who, { limit: 2, name: "order.created" }))).toEqual([11, 12]);
    const { cursor } = newest.structuredContent;
    expect((await list(who, { after: cursor })).structuredContent).toEqual({ events: [], cursor, has_more: false, may_have_missed: false });
    await record(c, orderEvent(500));
    expect(totals(await list(who, { after: cursor }))).toEqual([500]);

    const page = await list(who, { after: encodeCursor(0), limit: 10 });
    expect([page.structuredContent.events.length, page.structuredContent.has_more]).toEqual([10, true]);
    expect((await list(who, { after: "nonsense" })).structuredContent).toMatchObject({ events: [], may_have_missed: true });
  });

  it("shows a webhook's event with the same ID, so a client with both can tell it's one", async () => {
    const c = company();
    const who = await addMember(c);
    await subscribed(who);
    await drain();
    await record(c, orderEvent(1));
    await publish(who);
    await drain();
    expect((await list(who)).structuredContent.events.map((e) => e.eventId)).toEqual([net.received[0]!.body.eventId]);
  });
});

describe("sending each event once", () => {
  it("sends it once when every message arrives twice", async () => {
    const c = company();
    const who = await addMember(c);
    await subscribed(who);
    await drain();
    await record(c, orderEvent(1));
    await publish(who);
    const [message] = take();
    await deliverBatch(EVENTS_QUEUE, [message]);
    const deliveries = take();
    await deliverBatch(EVENTS_QUEUE, [message]); // the publish again
    expect(take()).toEqual([]);
    await deliverBatch(EVENTS_QUEUE, deliveries);
    await deliverBatch(EVENTS_QUEUE, deliveries, 2); // the delivery again
    expect(net.received).toHaveLength(1);
  });

  it("sends each event once when two orders are published at the same moment", async () => {
    const c = company();
    const who = await addMember(c);
    await subscribed(who);
    await drain();
    await record(c, orderEvent(1));
    await record(c, orderEvent(2));
    await Promise.all([publish(who), publish(who)]);
    await drain();
    expect(net.received.map((r) => (r.body.data as { total: number }).total).sort()).toEqual([1, 2]);
  });

  it("a retry after a failure, or a lost answer, has the same IDs, so the client can tell", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = company();
    const who = await addMember(c);
    await subscribed(who);
    await drain();
    await record(c, orderEvent(1));
    await publish(who);
    await deliverBatch(EVENTS_QUEUE, take());
    const deliveries = take();
    net.reply = () => new Response(null, { status: 503 });
    expect(await deliverBatch(EVENTS_QUEUE, deliveries)).toEqual({ acked: 0, retried: 1 });
    net.reply = () => new Response(null, { status: 200 });
    expect(await deliverBatch(EVENTS_QUEUE, deliveries, 2)).toEqual({ acked: 1, retried: 0 });
    expect(net.received).toHaveLength(2);
    expect(net.received[1]!.body.eventId).toBe(net.received[0]!.body.eventId);
    expect(net.received[1]!.headers.get("webhook-id")).toBe(net.received[0]!.headers.get("webhook-id"));
  });
});

describe("a client that receives an event twice", () => {
  it("ignores the copy, by its event ID", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = company();
    const who = await addMember(c);
    await subscribed(who);
    await drain();

    // A client as the extension describes one: check the signature, then act
    // once on each event ID within a subscription. Its first answer gets lost
    // after it has acted, which is the one case where a repeat must be sent.
    const acted: unknown[] = [];
    const known = new Set<string>();
    let answers = 0;
    net.reply = async () => {
      const { headers, text, body } = net.received.at(-1)!;
      const expected = await sign(SECRET, headers.get("webhook-id")!, Number(headers.get("webhook-timestamp")), text);
      if (headers.get("webhook-signature") !== expected) return new Response(null, { status: 401 });
      const key = `${headers.get("x-mcp-subscription-id")} ${String(body.eventId)}`;
      if (!known.has(key)) {
        known.add(key);
        acted.push(body.data);
      }
      if (++answers === 1) throw new TypeError("The connection was lost before the answer arrived");
      return new Response(null, { status: 200 });
    };

    const [first, second] = [orderEvent(1), orderEvent(1)]; // alike in everything but their number
    await record(c, first);
    await publish(who);
    await deliverBatch(EVENTS_QUEUE, take());
    const deliveries = take();
    expect(await deliverBatch(EVENTS_QUEUE, deliveries)).toEqual({ acked: 0, retried: 1 });
    expect(await deliverBatch(EVENTS_QUEUE, deliveries, 2)).toEqual({ acked: 1, retried: 0 });
    expect(net.received).toHaveLength(2); // sent twice...
    expect(acted).toEqual([first.data]); // ...acted on once

    // A different event isn't taken for a copy.
    await record(c, second);
    await publish(who);
    await drain();
    expect(acted).toEqual([first.data, second.data]);
  });
});

describe("when something goes wrong", () => {
  it("a client that's down doesn't hold up another", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = company();
    const [down, up] = [await addMember(c), await addMember(c)];
    await subscribed(down, { delivery: webhook(`${HOOK}/down`) });
    await subscribed(up, { delivery: webhook(`${HOOK}/up`) });
    await drain();
    net.reply = () => {
      if (net.received.at(-1)!.url.endsWith("/down")) throw new TypeError("connection refused");
      return new Response(null, { status: 202 });
    };
    await record(c, orderEvent(1));
    await publish(up);
    await deliverBatch(EVENTS_QUEUE, take());
    expect(await deliverBatch(EVENTS_QUEUE, take())).toEqual({ acked: 1, retried: 1 });
  });

  it("a send that fails after the commit fails nothing, and the hourly sweep publishes the event", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const c = company();
    const who = await addMember(c);
    await subscribed(who);
    await drain();
    await record(c, orderEvent(1));
    vi.mocked(env.SALES_EVENTS.sendBatch).mockRejectedValueOnce(new Error("Queues is unavailable"));
    await publish(who); // doesn't throw
    expect(logged).toHaveBeenCalled();
    expect(queue).toEqual([]);

    await worker.scheduled();
    const sweep = take().filter((m) => m.tenant.orgId === c.orgId);
    expect(sweep).toEqual([{ v: 1, kind: "sweep", tenant: { orgId: c.orgId, userId: "service-event-sweep", requestId: expect.any(String) } }]);
    await deliverBatch(EVENTS_QUEUE, sweep);
    await drain();
    expect(net.received).toHaveLength(1);
    // The next hour there's nothing left to do.
    await deliverBatch(EVENTS_QUEUE, sweep);
    expect(queue).toEqual([]);
  });

  it("a publish that stops halfway is picked up where it stopped", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const c = company();
    const who = await addMember(c);
    await subscribed(who);
    await drain();
    await record(c, orderEvent(1));
    await publish(who);
    const message = take();
    // The event has been offered, but its delivery can't be queued.
    vi.mocked(env.SALES_EVENTS.sendBatch).mockRejectedValueOnce(new Error("Queues is unavailable"));
    expect(await deliverBatch(EVENTS_QUEUE, message)).toEqual({ acked: 0, retried: 1 });
    await deliverBatch(EVENTS_QUEUE, message, 2);
    await drain();
    expect(net.received).toHaveLength(1);
  });

  it("gives up on a delivery from the dead-letter queue, and the client can still poll for it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const c = company();
    const who = await addMember(c);
    const { cursor } = await subscribed(who);
    await drain();
    await record(c, orderEvent(9));
    await publish(who);
    await deliverBatch(EVENTS_QUEUE, take());
    const deliveries = take();
    expect(await deliverBatch(EVENTS_DLQ, deliveries)).toEqual({ acked: 1, retried: 0 });
    await deliverBatch(EVENTS_QUEUE, deliveries);
    expect(net.received).toEqual([]);
    const { result } = await rpc(who, "events/poll", { name: "order.created", cursor });
    expect(result).toMatchObject({ events: [{ data: { total: 9 } }] });
  });

  it("settles a message it can't read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await deliverBatch(EVENTS_QUEUE, ["not a message", { v: 2 }])).toEqual({ acked: 2, retried: 0 });
  });
});

describe("events/unsubscribe", () => {
  it("stops deliveries, even one already queued", async () => {
    const c = company();
    const who = await addMember(c);
    await subscribed(who);
    await drain();
    await record(c, orderEvent(1));
    await publish(who);
    await deliverBatch(EVENTS_QUEUE, take());
    const target = { name: "order.created", arguments: {}, delivery: { url: HOOK } };
    expect((await rpc(who, "events/unsubscribe", target)).error).toBeUndefined();
    await drain();
    expect(net.received).toEqual([]);
    expect((await rpc(who, "events/unsubscribe", target)).error).toMatchObject({ code: -32023 });
  });
});

describe("events/poll", () => {
  it("starts from now, then pages through what's new, oldest first", async () => {
    const c = company();
    const who = await addMember(c);
    const poll = async (params: Record<string, unknown>) =>
      (await rpc(who, "events/poll", { name: "order.created", arguments: {}, ...params })).result as {
        events: Array<{ data: { total: number } }>;
        cursor: string;
        hasMore: boolean;
        truncated: boolean;
      };
    await record(c, orderEvent(1));
    const start = await poll({ cursor: null });
    expect(start).toMatchObject({ resultType: "complete", events: [], hasMore: false, truncated: false, nextPollMs: 60_000 });

    for (let total = 2; total <= 12; total++) await record(c, orderEvent(total)); // past 10, where text and numbers sort differently
    const first = await poll({ cursor: start.cursor, maxEvents: 10 });
    expect(first.events.map((e) => e.data.total)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(first.hasMore).toBe(true);
    const second = await poll({ cursor: first.cursor, maxEvents: 10 });
    expect(second.events.map((e) => e.data.total)).toEqual([12]);
    expect(await poll({ cursor: second.cursor })).toMatchObject({ events: [], hasMore: false });

    const large = await poll({ cursor: start.cursor, arguments: { min_total: 11 } });
    expect(large.events.map((e) => e.data.total)).toEqual([11, 12]);
    expect(large.cursor).toBe(second.cursor); // past the small ones too
  });

  it("says events may be missing when it can't go on from a cursor", async () => {
    const who = await addMember(company());
    for (const cursor of ["nonsense", encodeCursor(999)]) {
      expect((await rpc(who, "events/poll", { name: "order.created", cursor })).result).toMatchObject({ events: [], truncated: true });
    }
  });
});
