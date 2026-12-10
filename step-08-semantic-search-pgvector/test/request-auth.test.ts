import { describe, expect, it } from "vitest";
import { getAuth, withRequestAuth } from "../src/auth/auth";

// Better Auth's plugins keep state of their own (the CIMD plugin shares
// in-flight metadata fetches), so an instance must never outlive the request
// that made it: deployed, a shared one let one ChatGPT authorize request wait
// on a promise from another, which Workers refuses (src/auth/auth.ts).

describe("the Better Auth instance", () => {
  it("is one per request: shared inside a request, never between two", async () => {
    const [first, second] = await Promise.all([
      withRequestAuth(async () => {
        const a = getAuth();
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(getAuth()).toBe(a); // the same instance for the whole request
        return a;
      }),
      withRequestAuth(async () => getAuth()),
    ]);
    expect(first).not.toBe(second);
  });

  it("is never shared outside a request either", () => {
    expect(getAuth()).not.toBe(getAuth());
  });
});
