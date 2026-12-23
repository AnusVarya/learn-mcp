import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EventMessage } from "../src/events/messages";
import { EVENTS_QUEUE } from "../src/events/queue";
import { isServiceIdentity, SWEEP_USER, sweepOutboxes } from "../src/events/sweep";
import worker from "../src/index";

// Step 16: work with no person behind it runs under its own service identity,
// with the least scope it needs (AGENTS.md, "Authority at run time"; book
// lesson 20.14). The hourly outbox sweep is the one such job here. It may only
// ask for a company's recorded events to be offered again; it can't do a
// person's work, and a person's work can't run under its name.

afterEach(() => vi.restoreAllMocks());

/** Delivers one message to the events queue's consumer, and says whether it was settled (acked). */
async function consume(body: EventMessage) {
  const batch = createMessageBatch(EVENTS_QUEUE, [{ id: crypto.randomUUID(), timestamp: Date.now(), attempts: 1, body }]);
  const ctx = createExecutionContext();
  await worker.queue(batch);
  const result = await getQueueResult(batch, ctx);
  return { acked: result.explicitAcks.length === 1 };
}

const refusals = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.filter(([entry]: unknown[]) => (entry as { event?: string } | undefined)?.event === "events.identity_refused");

describe("the event sweep's service identity", () => {
  it("is not a person's ID, and every sweep message carries it", async () => {
    expect(isServiceIdentity(SWEEP_USER)).toBe(true);
    // Better Auth makes user IDs of letters and digits only.
    expect(isServiceIdentity("Xk29fQ0aLm3PzT7")).toBe(false);

    const now = new Date().toISOString();
    await env.AUTH_DB.prepare(`insert or ignore into "organization" ("id", "name", "slug", "createdAt") values ('sweep-co', 'Sweep Co', 'sweep-co', ?)`).bind(now).run();
    const sent: unknown[] = [];
    vi.spyOn(env.SALES_EVENTS, "sendBatch").mockImplementation(async (batch) => {
      for (const request of batch) sent.push(request.body);
      return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
    });
    await sweepOutboxes();
    expect(sent.length).toBeGreaterThan(0);
    for (const message of sent as EventMessage[]) {
      expect(message.kind).toBe("sweep");
      expect(message.tenant.userId).toBe(SWEEP_USER);
    }
  });

  it("is refused for anything but a sweep: a service can't publish or deliver as if it were a person", async () => {
    const errors = vi.spyOn(console, "error");
    const tenant = { orgId: "sweep-co", userId: SWEEP_USER, requestId: crypto.randomUUID() };
    expect(await consume({ v: 1, kind: "publish", tenant })).toEqual({ acked: true });
    expect(await consume({ v: 1, kind: "deliver", tenant, subscriptionId: "sub-1", seq: 1 })).toEqual({ acked: true });
    expect(refusals(errors)).toHaveLength(2);
  });

  it("can't be skipped: a sweep message under a person's name is refused", async () => {
    const errors = vi.spyOn(console, "error");
    const tenant = { orgId: "sweep-co", userId: "Xk29fQ0aLm3PzT7", requestId: crypto.randomUUID() };
    expect(await consume({ v: 1, kind: "sweep", tenant })).toEqual({ acked: true });
    expect(refusals(errors)).toHaveLength(1);
    expect(refusals(errors)[0]![0]).toMatchObject({ kind: "sweep", actor: "Xk29fQ0aLm3PzT7" });
  });

  it("is logged as the service when it runs", async () => {
    const logs = vi.spyOn(console, "log");
    await consume({ v: 1, kind: "sweep", tenant: { orgId: "sweep-co", userId: SWEEP_USER, requestId: crypto.randomUUID() } });
    expect(logs.mock.calls.map(([entry]) => entry)).toContainEqual({ event: "events.sweep", orgId: "sweep-co", actor: SWEEP_USER, actor_kind: "service" });
  });
});
