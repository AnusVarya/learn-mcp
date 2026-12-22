import type { Client as McpClient } from "@modelcontextprotocol/client";
import { afterAll, describe, expect, it } from "vitest";
import { connect, fetchWorker, tenant } from "./helpers";

// Each test uses people and addresses of its own, so the counts start at zero.
//
// Step 16: the per-person and per-IP limits that come from Cloudflare's rate
// limiting binding (wrangler.jsonc, threat model R7). The exact per-person
// write limit is tested in rate-limit.test.ts, and the limit on every /mcp
// request in token-checks.test.ts, which has real tokens.

const clients: McpClient[] = [];
afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
});

type Result = { isError?: boolean; content: Array<{ text?: string }> };
const text = (r: Result) => r.content.map((c) => c.text ?? "").join("\n");

describe("searches by meaning", () => {
  it("are limited to 30 a minute per person, and each person has their own count", async () => {
    const who = tenant(`searcher-${crypto.randomUUID().slice(0, 8)}`, "karachi-foods", "member");
    const client = await connect(who);
    clients.push(client);
    const answers: Result[] = [];
    for (let i = 0; i < 31; i++) {
      answers.push((await client.callTool({ name: "find_products", arguments: { need: `cooking oil ${i}` } })) as Result);
    }
    expect(answers.slice(0, 30).some((a) => /Search limit reached/.test(text(a)))).toBe(false);
    expect(answers[30]!.isError).toBe(true);
    expect(text(answers[30]!)).toMatch(/^Search limit reached: each user can make at most 30 searches a minute\. Nothing was searched\./);

    // A colleague in the same company isn't held back by it.
    const colleague = await connect(tenant(`colleague-${crypto.randomUUID().slice(0, 8)}`, "karachi-foods", "member"));
    clients.push(colleague);
    const theirs = (await colleague.callTool({ name: "search_sales_policy", arguments: { question: "What are the credit terms?" } })) as Result;
    expect(text(theirs)).not.toMatch(/Search limit reached/);
  });
});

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
