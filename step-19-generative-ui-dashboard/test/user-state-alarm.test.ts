import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DRAFT_TTL_MS } from "../src/state/draft";
import { WRITE_WINDOW_MS } from "../src/state/rate-limit";
import { userState } from "../src/state/user-state-stub";
import { tenantEnvelope } from "../src/tenant/keys";
import { tenant } from "./helpers";

// UserState's alarm (step 11): a draft nobody has changed for 24 hours is
// cleared, and an object with nothing left forgets everything. Nobody waits a
// day here: the tests move stored times into the past, then fire the alarm
// at once with runDurableObjectAlarm.

const HOUR = 60 * 60 * 1000;
const oil = (quantity: number) => ({ product: "Sunflower Oil 5L", quantity });
const fresh = () => {
  const who = tenant(`idle-${crypto.randomUUID().slice(0, 8)}`, "karachi-foods", "member");
  return { stub: userState(who), envelope: tenantEnvelope(who) };
};
type Stub = ReturnType<typeof userState>;

const alarmAt = (stub: Stub) => runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
const stored = (stub: Stub) => runInDurableObject(stub, (_i, state) => [...state.storage.kv.list()].map(([key]) => key).sort());
/** Pretends the draft was last changed `ago` milliseconds ago. */
const age = (stub: Stub, ago: number) =>
  runInDurableObject(stub, (_i, state) => {
    const draft = state.storage.kv.get<{ updatedAt: number }>("draft")!;
    state.storage.kv.put("draft", { ...draft, updatedAt: Date.now() - ago });
  });

describe("UserState alarm", () => {
  it("is set for 24 hours after each change to the draft", async () => {
    const { stub, envelope } = fresh();
    expect(await alarmAt(stub)).toBeNull(); // no draft, no alarm
    const before = Date.now();
    await stub.addToDraft(envelope, { lines: [oil(1)] });
    const first = (await alarmAt(stub))!;
    expect(first).toBeGreaterThanOrEqual(before + DRAFT_TTL_MS);
    expect(first).toBeLessThanOrEqual(Date.now() + DRAFT_TTL_MS);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await stub.addToDraft(envelope, { lines: [oil(1)] });
    expect((await alarmAt(stub))!).toBeGreaterThan(first); // pushed back, still one alarm
  });

  it("clears a draft untouched for 24 hours, then forgets everything", async () => {
    const { stub, envelope } = fresh();
    await stub.addToDraft(envelope, { customer: "Gulshan Mart", lines: [oil(2)] });
    await age(stub, DRAFT_TTL_MS + 1000);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stored(stub)).toEqual([]); // owner and draft gone
    expect(await alarmAt(stub)).toBeNull();
    // The next call starts afresh: an empty draft, and the owner recorded again.
    expect(await stub.viewDraft(envelope)).toMatchObject({ ok: true, draft: null });
    expect(await stored(stub)).toEqual(["owner"]);
  });

  it("keeps a draft changed since the alarm was set, and moves the alarm to the new time", async () => {
    const { stub, envelope } = fresh();
    await stub.addToDraft(envelope, { lines: [oil(1)] });
    await age(stub, 3 * HOUR); // changed 3 hours ago: 21 hours to go
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.viewDraft(envelope)).toMatchObject({ draft: { lines: [oil(1)] } });
    const next = (await alarmAt(stub))!;
    expect(Math.abs(next - (Date.now() + 21 * HOUR))).toBeLessThan(60_000);
  });

  it("is safe to run twice", async () => {
    const { stub, envelope } = fresh();
    await stub.addToDraft(envelope, { lines: [oil(1)] });
    await age(stub, DRAFT_TTL_MS + 1000);
    await runDurableObjectAlarm(stub);
    // A repeat delivery: nothing is scheduled, nothing is stored, nothing breaks.
    expect(await runDurableObjectAlarm(stub)).toBe(false);
    await runInDurableObject(stub, (instance) => instance.alarm());
    expect(await stored(stub)).toEqual([]);
  });

  it("doesn't clear a draft while it's being submitted", async () => {
    const { stub, envelope } = fresh();
    await stub.addToDraft(envelope, { customer: "Gulshan Mart", lines: [oil(1)] });
    await age(stub, DRAFT_TTL_MS + 1000);
    const begin = await stub.beginSubmit(envelope);
    if (!begin.ok) throw new Error(begin.reason);
    await runDurableObjectAlarm(stub);
    expect(await stub.viewDraft(envelope)).toMatchObject({ draft: { submitting: { token: begin.token } } });
    // It looks again just after the lock ends.
    expect((await alarmAt(stub))!).toBe(begin.draft.submitting!.until + 1000);
    // The submit finishes normally.
    expect(await stub.finishSubmit(envelope, begin.token, "SO-10176")).toEqual({ ok: true, cleared: true });
  });

  it("keeps recent write times so the rate limit still holds, and cleans up after them", async () => {
    const { stub, envelope } = fresh();
    await stub.addToDraft(envelope, { lines: [oil(1)] });
    await stub.takeWriteSlot(envelope);
    await age(stub, DRAFT_TTL_MS + 1000);
    await runDurableObjectAlarm(stub);
    expect(await stored(stub)).toEqual(["owner", "writes"]); // the draft is gone, the count isn't
    const next = (await alarmAt(stub))!;
    expect(next).toBeGreaterThan(Date.now());
    expect(next).toBeLessThanOrEqual(Date.now() + WRITE_WINDOW_MS);
    // Once those writes have left the window, the next alarm forgets everything.
    await runInDurableObject(stub, (_i, state) => state.storage.kv.put("writes", [Date.now() - WRITE_WINDOW_MS - 1]));
    await runDurableObjectAlarm(stub);
    expect(await stored(stub)).toEqual([]);
  });
});
