import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { SalesEvent } from "../src/events/definitions";
import { type Delivery, MAX_PENDING, MAX_SUBSCRIPTIONS, type NewSubscription, SECRET_OVERLAP_MS } from "../src/state/subscriptions";
import { userState } from "../src/state/user-state-stub";
import { tenantEnvelope } from "../src/tenant/keys";
import { tenant } from "./helpers";
import { HOOK, SECRET } from "./event-helpers";

// Event subscriptions in UserState (step 15), with no database and no network.

const HOUR = 60 * 60 * 1000;
const person = (orgId = "karachi-foods", userId = `sub-${crypto.randomUUID().slice(0, 8)}`) => {
  const who = tenant(userId, orgId, "member");
  return { who, stub: userState(who), envelope: tenantEnvelope(who) };
};
const wants = (id: string, change: Partial<NewSubscription> = {}): NewSubscription => ({
  id, name: "order.created", filters: {}, url: HOOK, secret: SECRET, draft: false, verifiedAt: Date.now(), expiresAt: Date.now() + 24 * HOUR, start: 0, ...change,
});
const order = (seq: number, total = 1000): SalesEvent & { seq: number } => ({
  seq, eventId: crypto.randomUUID(), name: "order.created", timestamp: "2026-12-17T10:00:00.000Z",
  data: { order_id: `SO-${seq}`, order_date: "2026-12-17", customer_name: "Gulshan Mart", total },
});
const target = (seq: number): SalesEvent & { seq: number } => ({
  seq, eventId: crypto.randomUUID(), name: "sales.threshold_reached", timestamp: "2026-12-17T10:00:00.000Z", data: { month: "2026-12", total: 10, threshold: 9 },
});
/** Starts an attempt, ends it again, and returns what it would have sent. */
const look = async ({ stub, envelope }: Pick<ReturnType<typeof person>, "stub" | "envelope">, seq: number) => {
  const delivery = await stub.beginDelivery(envelope, "s", seq);
  await stub.endAttempt(envelope, "s", seq);
  return delivery as Delivery | null;
};
const stored = (stub: ReturnType<typeof userState>) => runInDurableObject(stub, (_i, state) => [...state.storage.kv.list()].map(([key]) => key).sort());

describe("what a subscription is offered", () => {
  it("only the kind it asked for, and only orders of at least min_total", async () => {
    const { stub, envelope } = person();
    await stub.subscribe(envelope, wants("big", { filters: { min_total: 5000 } }));
    await stub.subscribe(envelope, wants("target", { name: "sales.threshold_reached" }));
    const due = await stub.offer(envelope, [order(1, 4999.99), order(2, 5000), target(3)]);
    expect(due.sort((a, b) => a.seq - b.seq)).toEqual([{ subscriptionId: "big", seq: 2 }, { subscriptionId: "target", seq: 3 }]);
    expect(await stub.oldestSeen(envelope)).toBe(3);
  });

  it("each event once, however often it's offered; but again if its delivery was never queued", async () => {
    const { stub, envelope } = person();
    await stub.subscribe(envelope, wants("s"));
    const due = await stub.offer(envelope, [order(1)]);
    // The consumer stopped here, before the queue took it: the retry gets it again.
    expect(await stub.offer(envelope, [])).toEqual(due);
    await stub.markQueued(envelope, due);
    expect(await stub.offer(envelope, [order(1)])).toEqual([]);
    await stub.settle(envelope, "s", 1);
    expect(await stub.offer(envelope, [order(1)])).toEqual([]);
    expect(await look({ stub, envelope }, 1)).toBeNull();
  });

  it("is safe when the delivery finishes before it's marked as queued", async () => {
    const { stub, envelope } = person();
    await stub.subscribe(envelope, wants("s"));
    const due = await stub.offer(envelope, [order(1)]);
    await stub.settle(envelope, "s", 1);
    await stub.markQueued(envelope, due);
    expect(await stub.offer(envelope, [])).toEqual([]);
  });

  it("is sent by one attempt at a time", async () => {
    const { stub, envelope } = person();
    await stub.subscribe(envelope, wants("s"));
    await stub.offer(envelope, [order(1)]);
    const attempts = await Promise.all([1, 2, 3].map(() => stub.beginDelivery(envelope, "s", 1)));
    expect(attempts.filter((a) => a !== "busy")).toHaveLength(1);
    await stub.endAttempt(envelope, "s", 1);
    expect(await stub.beginDelivery(envelope, "s", 1)).toMatchObject({ url: HOOK });
  });

  it("never skips over events it hasn't been shown", async () => {
    const { stub, envelope } = person();
    await stub.subscribe(envelope, wants("s", { start: 2 }));
    expect(await stub.offer(envelope, [order(5)])).toEqual([]);
    expect((await stub.offer(envelope, [order(3), order(4), order(5)])).map((d) => d.seq)).toEqual([3, 4, 5]);
  });

  it(`holds at most ${MAX_PENDING} waiting events, and takes the rest later`, async () => {
    const { stub, envelope } = person();
    await stub.subscribe(envelope, wants("s"));
    const events = Array.from({ length: MAX_PENDING + 5 }, (_, i) => order(i + 1));
    expect(await stub.offer(envelope, events)).toHaveLength(MAX_PENDING);
    expect(await stub.oldestSeen(envelope)).toBe(MAX_PENDING);
    for (let seq = 1; seq <= 5; seq++) await stub.settle(envelope, "s", seq);
    expect((await stub.offer(envelope, events)).map((d) => d.seq)).toContain(MAX_PENDING + 5);
  });
});

describe("the cursor sent with an event", () => {
  it("never passes an event that is still waiting", async () => {
    const { stub, envelope } = person();
    await stub.subscribe(envelope, wants("s"));
    await stub.offer(envelope, [order(1), order(2), order(3)]);
    expect((await look({ stub, envelope }, 3))?.cursor).toBe(0);
    await stub.settle(envelope, "s", 1);
    await stub.settle(envelope, "s", 3);
    expect((await look({ stub, envelope }, 2))?.cursor).toBe(1);
    await stub.settle(envelope, "s", 2);
    expect(await stub.subscribe(envelope, wants("s"))).toEqual({ ok: true, cursor: 3 });
  });
});

describe("subscribing", () => {
  it("again renews: same place, same waiting events, and both secrets for a while", async () => {
    const { stub, envelope } = person();
    await stub.subscribe(envelope, wants("s"));
    await stub.offer(envelope, [order(1)]);
    const before = await look({ stub, envelope }, 1);
    const newSecret = `whsec_${btoa("another secret that is 32 bytes.")}`;
    await stub.subscribe(envelope, wants("s", { secret: newSecret, start: 0 }));
    expect(await look({ stub, envelope }, 1)).toEqual({ ...before, secrets: [newSecret, SECRET] });
    await runInDurableObject(stub, (_i, state) => {
      const s = state.storage.kv.get<{ oldSecret: { until: number } }>("subscription:s")!;
      state.storage.kv.put("subscription:s", { ...s, oldSecret: { ...s.oldSecret, until: Date.now() - SECRET_OVERLAP_MS } });
    });
    expect((await look({ stub, envelope }, 1))?.secrets).toEqual([newSecret]);
  });

  it(`stops at ${MAX_SUBSCRIPTIONS} each, but still lets one be renewed`, async () => {
    const { stub, envelope } = person();
    for (let i = 0; i < MAX_SUBSCRIPTIONS; i++) expect(await stub.subscribe(envelope, wants(`s${i}`))).toMatchObject({ ok: true });
    expect(await stub.subscribe(envelope, wants("one-more"))).toMatchObject({ ok: false, reason: expect.stringMatching(/at most 10/) });
    expect(await stub.subscribe(envelope, wants("s0"))).toMatchObject({ ok: true });
  });

  it("ends when it's removed or expires", async () => {
    const { stub, envelope } = person();
    await stub.subscribe(envelope, wants("gone"));
    await stub.subscribe(envelope, wants("old", { expiresAt: Date.now() - 1 }));
    expect(await stub.unsubscribe(envelope, "gone")).toBe(true);
    expect(await stub.unsubscribe(envelope, "gone")).toBe(false);
    expect(await stub.oldestSeen(envelope)).toBeNull();
    expect(await stored(stub)).toEqual(["owner"]); // the secrets are gone too
  });
});

describe("whose subscriptions they are", () => {
  it("shows and gives nothing to an envelope naming another company or person", async () => {
    const { stub, envelope, who } = person();
    await stub.subscribe(envelope, wants("s"));
    for (const other of [{ ...envelope, orgId: "lahore-traders" }, { ...envelope, userId: "someone-else" }]) {
      expect(await stub.oldestSeen(other)).toBeNull();
      expect(await stub.offer(other, [order(1)])).toEqual([]);
      expect(await stub.beginDelivery(other, "s", 1)).toBeNull();
      expect(await stub.unsubscribe(other, "s")).toBe(false);
      await stub.dropSubscriptions(other);
      expect(await stub.subscribe(other, wants("theirs"))).toMatchObject({ ok: false });
    }
    expect(await stub.oldestSeen(envelope)).toBe(0);
    // The same person in another company has none.
    expect(await person("lahore-traders", who.userId).stub.oldestSeen({ ...envelope, orgId: "lahore-traders" })).toBeNull();
  });

  it("leaves nothing behind in the object of someone who never subscribed", async () => {
    const { stub, envelope } = person();
    expect(await stub.oldestSeen(envelope)).toBeNull();
    expect(await stub.offer(envelope, [order(1)])).toEqual([]);
    expect(await stored(stub)).toEqual([]);
  });
});

describe("the alarm that cleans up", () => {
  it("keeps subscriptions when it clears an idle draft, and forgets everything once they've ended", async () => {
    const { stub, envelope } = person();
    await stub.addToDraft(envelope, { lines: [{ product: "Sunflower Oil 5L", quantity: 1 }] });
    const expiresAt = Date.now() + 20 * HOUR;
    await stub.subscribe(envelope, wants("s", { expiresAt }));
    await runInDurableObject(stub, (_i, state) => {
      state.storage.kv.put("draft", { ...state.storage.kv.get<object>("draft")!, updatedAt: Date.now() - 25 * HOUR });
    });
    await runDurableObjectAlarm(stub);
    expect(await stored(stub)).toEqual(["owner", "subscription:s"]);
    expect(await runInDurableObject(stub, (_i, state) => state.storage.getAlarm())).toBe(expiresAt);

    await stub.subscribe(envelope, wants("s", { expiresAt: Date.now() - 1 }));
    await runDurableObjectAlarm(stub);
    expect(await stored(stub)).toEqual([]);
  });
});
