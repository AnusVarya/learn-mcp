import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { userState } from "../src/state/user-state-stub";
import { tenantEnvelope, tenantObjectName } from "../src/tenant/keys";
import { tenant } from "./helpers";

// UserState (step 11): one Durable Object per person per company. The same
// user ID in two companies must reach two different objects with separate
// storage, or one company's draft order and rate limit would show up in the
// other's. User IDs are unique in Better Auth, but a dedicated company's SSO
// or a future import could repeat one, so the company is part of the name.

const a = tenant("ayesha", "karachi-foods", "member");
const b = tenant("ayesha", "lahore-traders", "member"); // the same user ID in another company

describe("UserState naming", () => {
  it("gives the same user ID in two companies two different objects", () => {
    const idA = env.USER_STATE.idFromName(tenantObjectName(a));
    const idB = env.USER_STATE.idFromName(tenantObjectName(b));
    expect(idA.equals(idB)).toBe(false);
    // And the helper picks exactly those objects, by those names.
    expect(userState(a).id.equals(idA)).toBe(true);
    expect(userState(b).id.equals(idB)).toBe(true);
  });

  it("names the object from the verified company and user", () => {
    expect(userState(a).id.name).toBe("org:karachi-foods:user:ayesha");
  });

  it("records each object's own owner", async () => {
    expect(await userState(a).owner(tenantEnvelope(a))).toEqual({ ok: true, owner: { orgId: "karachi-foods", userId: "ayesha" } });
    expect(await userState(b).owner(tenantEnvelope(b))).toEqual({ ok: true, owner: { orgId: "lahore-traders", userId: "ayesha" } });
  });

  it("never shares storage between the two companies' objects", async () => {
    await runInDurableObject(userState(a), (_instance, state) => {
      state.storage.kv.put("probe", "only karachi-foods");
    });
    const seenByB = await runInDurableObject(userState(b), (_instance, state) => state.storage.kv.get("probe"));
    expect(seenByB).toBeUndefined();
    const seenByA = await runInDurableObject(userState(a), (_instance, state) => state.storage.kv.get("probe"));
    expect(seenByA).toBe("only karachi-foods");
  });

  it("refuses a caller who isn't the object's owner", async () => {
    // Company B's envelope sent to company A's object: what a naming bug would look like.
    expect(await userState(a).owner(tenantEnvelope(b))).toEqual({ ok: false, reason: expect.stringMatching(/another user or company/) });
  });
});
