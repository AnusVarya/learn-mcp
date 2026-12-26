import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { MAX_DRAFT_LINES } from "../src/state/draft";
import { userState } from "../src/state/user-state-stub";
import { tenantEnvelope } from "../src/tenant/keys";
import { tenant } from "./helpers";

// The draft inside UserState, without Neon: how lines add up, the limits, and
// the submit lock that stops two submit_draft calls from making two orders.
// test/draft-tools.test.ts checks the tools end to end against Neon.

// A new user per test, so each starts with an empty draft.
const fresh = () => {
  const who = tenant(`drafter-${crypto.randomUUID().slice(0, 8)}`, "karachi-foods", "member");
  return { stub: userState(who), envelope: tenantEnvelope(who), who };
};
const oil = (quantity: number) => ({ product: "Sunflower Oil 5L", quantity });

describe("UserState draft", () => {
  it("adds lines, adding up quantities of the same product in any case", async () => {
    const { stub, envelope } = fresh();
    await stub.addToDraft(envelope, { customer: "Gulshan Mart", lines: [oil(2)] });
    const result = await stub.addToDraft(envelope, { lines: [{ product: "sunflower oil 5l", quantity: 3 }, { product: "Basmati Rice 5kg", quantity: 1 }] });
    expect(result).toMatchObject({
      ok: true,
      draft: { customer: "Gulshan Mart", lines: [oil(5), { product: "Basmati Rice 5kg", quantity: 1 }] },
    });
  });

  it("replaces the customer when a new one is given, and keeps it otherwise", async () => {
    const { stub, envelope } = fresh();
    await stub.addToDraft(envelope, { customer: "Gulshan Mart", lines: [oil(1)] });
    await stub.addToDraft(envelope, { lines: [oil(1)] });
    expect((await stub.viewDraft(envelope)).ok && (await stub.viewDraft(envelope))).toMatchObject({ draft: { customer: "Gulshan Mart" } });
    await stub.addToDraft(envelope, { customer: "Clifton Grocers", lines: [] });
    expect(await stub.viewDraft(envelope)).toMatchObject({ draft: { customer: "Clifton Grocers", lines: [oil(2)] } });
  });

  it("refuses a change past the limits and leaves the draft as it was", async () => {
    const { stub, envelope } = fresh();
    await stub.addToDraft(envelope, { lines: [oil(9_999)] });
    expect(await stub.addToDraft(envelope, { lines: [oil(2)] })).toMatchObject({ ok: false, reason: expect.stringMatching(/limit/) });
    const many = Array.from({ length: MAX_DRAFT_LINES }, (_, i) => ({ product: `Product ${i}`, quantity: 1 }));
    expect(await stub.addToDraft(envelope, { lines: many })).toMatchObject({ ok: false, reason: expect.stringMatching(/at most/) });
    expect(await stub.viewDraft(envelope)).toMatchObject({ draft: { lines: [oil(9_999)] } });
  });

  it("can't be submitted empty or without a customer", async () => {
    const { stub, envelope } = fresh();
    expect(await stub.beginSubmit(envelope)).toMatchObject({ ok: false, reason: expect.stringMatching(/no draft/) });
    await stub.addToDraft(envelope, { lines: [oil(1)] });
    expect(await stub.beginSubmit(envelope)).toMatchObject({ ok: false, reason: expect.stringMatching(/no customer/) });
  });

  it("locks the draft while it's submitted: a second submit, a change or a clear is refused", async () => {
    const { stub, envelope } = fresh();
    await stub.addToDraft(envelope, { customer: "Gulshan Mart", lines: [oil(1)] });
    // Two submits at the same moment: exactly one gets the draft.
    const both = await Promise.all([stub.beginSubmit(envelope), stub.beginSubmit(envelope)]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(await stub.addToDraft(envelope, { lines: [oil(1)] })).toMatchObject({ ok: false, reason: expect.stringMatching(/being submitted/) });
    expect(await stub.clearDraft(envelope)).toMatchObject({ ok: false, reason: expect.stringMatching(/being submitted/) });
  });

  it("clears the draft only when the submit that holds the lock finishes", async () => {
    const { stub, envelope } = fresh();
    await stub.addToDraft(envelope, { customer: "Gulshan Mart", lines: [oil(1)] });
    const begin = await stub.beginSubmit(envelope);
    if (!begin.ok) throw new Error(begin.reason);
    expect(await stub.finishSubmit(envelope, "not-the-token", "SO-1")).toEqual({ ok: true, cleared: false });
    expect(await stub.finishSubmit(envelope, begin.token, "SO-10176")).toEqual({ ok: true, cleared: true });
    expect(await stub.viewDraft(envelope)).toEqual({ ok: true, draft: null, lastOrder: { orderId: "SO-10176", at: expect.any(Number) } });
    // A repeated submit says which order the draft became.
    expect(await stub.beginSubmit(envelope)).toMatchObject({ ok: false, reason: expect.stringMatching(/SO-10176/) });
  });

  it("keeps the draft, unlocked, when the submit is aborted", async () => {
    const { stub, envelope } = fresh();
    await stub.addToDraft(envelope, { customer: "Nobody", lines: [oil(1)] });
    const begin = await stub.beginSubmit(envelope);
    if (!begin.ok) throw new Error(begin.reason);
    await stub.abortSubmit(envelope, begin.token);
    expect(await stub.viewDraft(envelope)).toMatchObject({ draft: { customer: "Nobody", lines: [oil(1)], submitting: null } });
    expect(await stub.addToDraft(envelope, { customer: "Gulshan Mart", lines: [] })).toMatchObject({ ok: true });
  });

  it("frees a lock left by a submit that crashed, once it expires", async () => {
    const { stub, envelope } = fresh();
    await stub.addToDraft(envelope, { customer: "Gulshan Mart", lines: [oil(1)] });
    expect(await stub.beginSubmit(envelope)).toMatchObject({ ok: true });
    // Move the lock's expiry into the past, as if two minutes had gone by.
    await runInDurableObject(stub, (_instance, state) => {
      const draft = state.storage.kv.get<{ submitting: { token: string; until: number } }>("draft")!;
      state.storage.kv.put("draft", { ...draft, submitting: { ...draft.submitting, until: Date.now() - 1 } });
    });
    expect(await stub.addToDraft(envelope, { lines: [oil(1)] })).toMatchObject({ ok: true, draft: { lines: [oil(2)] } });
  });

  it("refuses every draft call from anyone but the owner", async () => {
    const { stub, envelope, who } = fresh();
    await stub.addToDraft(envelope, { customer: "Gulshan Mart", lines: [oil(1)] });
    const other = tenantEnvelope(tenant(who.userId, "lahore-traders", "member")); // same user ID, other company
    for (const result of [
      await stub.addToDraft(other, { lines: [oil(1)] }),
      await stub.viewDraft(other),
      await stub.clearDraft(other),
      await stub.beginSubmit(other),
    ]) {
      expect(result).toMatchObject({ ok: false, reason: expect.stringMatching(/another user or company/) });
    }
    expect(await stub.viewDraft(envelope)).toMatchObject({ draft: { lines: [oil(1)] } });
  });
});
