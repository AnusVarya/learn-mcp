import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { userState } from "../src/state/user-state-stub";
import { tenantEnvelope } from "../src/tenant/keys";
import { tenant } from "./helpers";

// UserState's alarm: an object with nothing left that counts forgets
// everything, and keeps what still does.

const fresh = () => {
  const who = tenant(`idle-${crypto.randomUUID().slice(0, 8)}`, "karachi-foods", "member");
  return { stub: userState(who), envelope: tenantEnvelope(who) };
};
const stored = (stub: ReturnType<typeof userState>) =>
  runInDurableObject(stub, (_i, state) => [...state.storage.kv.list()].map(([key]) => key).sort());

describe("UserState alarm", () => {
  it("keeps a used confirmation until it expires", async () => {
    const { stub, envelope } = fresh();
    expect(await stub.useConfirmation(envelope, "n1", Date.now() + 60_000)).toBe(true);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.useConfirmation(envelope, "n1", Date.now() + 60_000)).toBe(false);
  });

  it("forgets everything once nothing is left", async () => {
    const { stub, envelope } = fresh();
    await stub.useConfirmation(envelope, "n1", Date.now() + 60_000);
    await runInDurableObject(stub, (_i, state) => {
      state.storage.kv.put("confirmations_used", { n1: Date.now() - 1 });
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stored(stub)).toEqual([]);
  });
});
