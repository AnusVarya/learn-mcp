import { describe, expect, it } from "vitest";
import { fetchWorker } from "./helpers";

// The per-IP limit on sign-in (Cloudflare's rate limit binding). The
// per-person limit on /mcp is tested in token-checks.test.ts.

describe("sign-in", () => {
  const signIn = (ip: string) =>
    fetchWorker("http://localhost/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify({ email: "nobody@example.com", password: "wrong-password-123" }),
    });

  it("is limited to 20 attempts a minute per IP address, with when to try again", async () => {
    const ip = `203.0.113.${Math.floor(Math.random() * 200) + 1}`;
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++) statuses.push((await signIn(ip)).status);
    expect(statuses.slice(0, 20)).not.toContain(429);
    expect(statuses[20]).toBe(429);
    const refused = await signIn(ip);
    expect(refused.headers.get("retry-after")).toBe("60");
    expect(await refused.json()).toMatchObject({ error: "rate_limited" });

    // Another address isn't affected.
    expect((await signIn("198.51.100.7")).status).not.toBe(429);
  });
});
