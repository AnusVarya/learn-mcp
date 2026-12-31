import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { getAuth } from "../src/auth/auth";
import { STOCKROOM_SCOPES } from "../src/auth/scopes";
import { fetchWorker } from "./helpers";

// Two people in two companies, all the way through the front door: real signed
// tokens sent to the Worker's own fetch handler, as Claude or ChatGPT send
// them. It catches a break between the token check and the tools, such as the
// company being read from the wrong place.

const RESOURCE = new URL("/mcp", env.PUBLIC_URL).href;
const ISSUER = new URL("/api/auth", env.PUBLIC_URL).href;
const CLIENT = "https://claude.ai/oauth/mcp-oauth-client-metadata";

/** A token as our authorization server issues one, for this person and company. */
async function tokenFor(userId: string, orgId: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const { token } = await getAuth().api.signJWT({
    body: {
      payload: {
        sub: userId,
        org_id: orgId,
        azp: CLIENT,
        iss: ISSUER,
        aud: RESOURCE,
        iat: now,
        exp: now + 300,
        scope: [...STOCKROOM_SCOPES, "offline_access"].join(" "),
      },
    },
  });
  return token;
}

type Answer = { status: number; result?: Record<string, unknown>; error?: { message: string } };

/** One 2026-07-28 JSON-RPC request to /mcp with a bearer token, through the Worker's fetch handler. */
async function call(token: string, method: string, params: Record<string, unknown> = {}): Promise<Answer> {
  const version = "2026-07-28";
  const response = await fetchWorker("http://localhost/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": version,
      "mcp-method": method,
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": version,
          "io.modelcontextprotocol/clientInfo": { name: "stockroom-test", version: "0.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const text = await response.text();
  return { status: response.status, ...(text.startsWith("{") ? (JSON.parse(text) as Omit<Answer, "status">) : {}) };
}

const callTool = (token: string, name: string, args: Record<string, unknown>) => call(token, "tools/call", { name, arguments: args });

const id = crypto.randomUUID().slice(0, 8);
const A = { user: `fd-a-${id}`, org: `fd-co-a-${id}`, currency: "PKR", time_zone: "Asia/Karachi" };
const B = { user: `fd-b-${id}`, org: `fd-co-b-${id}`, currency: "USD", time_zone: "Europe/London" };
let asA: string;
let asB: string;

/** A company with one manager, as Better Auth stores them. */
async function seed({ user, org }: { user: string; org: string }) {
  const now = new Date().toISOString();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(`insert into "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") values (?, ?, ?, 0, ?, ?)`).bind(user, user, `${user}@example.com`, now, now),
    env.AUTH_DB.prepare(`insert into "organization" ("id", "name", "slug", "createdAt") values (?, ?, ?, ?)`).bind(org, org, org, now),
    env.AUTH_DB.prepare(`insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, 'admin', ?)`).bind(`m-${user}`, org, user, now),
  ]);
}

beforeAll(async () => {
  await Promise.all([seed(A), seed(B)]);
  [asA, asB] = await Promise.all([tokenFor(A.user, A.org), tokenFor(B.user, B.org)]);
});

describe("the front door: two people, two companies, real tokens", () => {
  it("lets each person in and shows each company only its own settings and members", async () => {
    for (const [token, mine] of [[asA, A], [asB, B]] as const) {
      const settings = { currency: mine.currency, time_zone: mine.time_zone };
      // Two calls: the client here shows no forms, so the change is confirmed by typing UPDATE.
      const first = await callTool(token, "update_company_settings", settings);
      const { confirmation } = first.result?.structuredContent as { confirmation: string };
      await callTool(token, "update_company_settings", { ...settings, confirmation, typed_confirmation: "UPDATE" });
    }
    const a = await callTool(asA, "get_company_settings", {});
    const b = await callTool(asB, "get_company_settings", {});
    expect(a.result?.structuredContent).toMatchObject({ currency: "PKR" });
    expect(b.result?.structuredContent).toMatchObject({ currency: "USD" });
    const members = JSON.stringify(await callTool(asA, "list_company_members", {}));
    expect(members).toContain(`${A.user}@example.com`);
    expect(members).not.toContain(B.user);
  });

  it("refuses a token that names a company its person doesn't belong to", async () => {
    // Signed by us and valid in every other way: only the membership check stands in the way.
    const aIntoB = await tokenFor(A.user, B.org);
    expect((await call(aIntoB, "tools/list")).status).toBe(403);
    const tool = await callTool(aIntoB, "get_company_settings", {});
    expect(tool.status).toBe(403);
    expect(JSON.stringify(tool)).not.toContain("USD");
  });
});
