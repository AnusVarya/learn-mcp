import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { getAuth } from "../src/auth/auth";
import { SCOPES, STOCKROOM_SCOPES } from "../src/auth/scopes";
import { fetchWorker } from "./helpers";

// Step 16: every check on an access token, one at a time, over HTTP, the way
// a client meets them. auth.test.ts covers "no token" and "not a token at
// all"; these use real tokens signed with the server's own key, and change one
// thing each. If any check quietly stopped working (a library upgrade, a
// wrong PUBLIC_URL), its test here fails.
//
// The tokens come from Better Auth's JWT plugin (auth.api.signJWT, which only
// server code can call), the same key requireMcpAuth checks against. The first
// test shows such a token is accepted, so each refusal below is caused by the
// one claim it changes.

const RESOURCE = new URL("/mcp", env.PUBLIC_URL).href;
const ISSUER = new URL("/api/auth", env.PUBLIC_URL).href;
const METADATA_URL = new URL("/.well-known/oauth-protected-resource/mcp", env.PUBLIC_URL).href;
const CLIENT = "https://claude.ai/oauth/mcp-oauth-client-metadata";

/** One user (u-tok) in one company (o-tok), written straight into D1 as Better Auth would. */
async function seedMembership(role: "admin" | "member") {
  const now = new Date().toISOString();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(
      `insert or replace into "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") values ('u-tok', 'Bilal', 'bilal@example.com', 0, ?, ?)`,
    ).bind(now, now),
    env.AUTH_DB.prepare(
      `insert or replace into "organization" ("id", "name", "slug", "createdAt") values ('o-tok', 'Lahore Traders', 'lahore-traders', ?)`,
    ).bind(now),
    env.AUTH_DB.prepare(
      `insert or replace into "member" ("id", "organizationId", "userId", "role", "createdAt") values ('m-tok', 'o-tok', 'u-tok', ?, ?)`,
    ).bind(role, now),
  ]);
}

/** A token as our authorization server issues one: for /mcp, from us, valid now, with all our scopes. */
function goodClaims(): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: "u-tok",
    org_id: "o-tok",
    azp: CLIENT,
    iss: ISSUER,
    aud: RESOURCE,
    iat: now,
    exp: now + 300,
    scope: [...STOCKROOM_SCOPES, "offline_access"].join(" "),
  };
}

/** Signs `claims` with the server's own signing key. */
async function mint(claims: Record<string, unknown>): Promise<string> {
  const { token } = await getAuth().api.signJWT({ body: { payload: claims } });
  return token;
}

/** One 2026-07-28 JSON-RPC request to /mcp with `token`, as Claude or ChatGPT would send it. */
async function call(token: string, method: string, params: Record<string, unknown> = {}) {
  const version = "2026-07-28";
  const name = params.name;
  const response = await fetchWorker("http://localhost/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": version,
      "mcp-method": method,
      ...(typeof name === "string" ? { "mcp-name": name } : {}),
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
  return { status: response.status, challenge: response.headers.get("www-authenticate") ?? "", body: await response.text() };
}

const listTools = (token: string) => call(token, "tools/list");

/** What every refused token must get: 401, invalid_token, and where to sign in again. */
function expectInvalidToken(answer: { status: number; challenge: string }) {
  expect(answer.status).toBe(401);
  expect(answer.challenge).toMatch(/^Bearer /);
  expect(answer.challenge).toContain('error="invalid_token"');
  expect(answer.challenge).toContain(`resource_metadata="${METADATA_URL}"`);
}

describe("an access token is accepted only if it was issued by us, for this server, and is valid now", () => {
  beforeEach(() => seedMembership("member"));

  it("accepts a token with the right issuer, audience, times and scopes", async () => {
    const answer = await listTools(await mint(goodClaims()));
    expect(answer.status).toBe(200);
    expect(answer.body).toContain("list_my_companies");
  });

  it("refuses a token issued for another service (wrong audience), so one can't be replayed here", async () => {
    expectInvalidToken(await listTools(await mint({ ...goodClaims(), aud: "https://billing.stockroom.example/api" })));
  });

  it("refuses a token for this server's origin rather than its /mcp resource", async () => {
    expectInvalidToken(await listTools(await mint({ ...goodClaims(), aud: new URL("/", env.PUBLIC_URL).href })));
  });

  it("refuses a token from another issuer, even when signed with a key we trust", async () => {
    expectInvalidToken(await listTools(await mint({ ...goodClaims(), iss: "https://login.attacker.example/api/auth" })));
  });

  it("refuses an expired token", async () => {
    const now = Math.floor(Date.now() / 1000);
    expectInvalidToken(await listTools(await mint({ ...goodClaims(), iat: now - 7200, exp: now - 3600 })));
  });

  it("refuses a token that isn't valid yet", async () => {
    const now = Math.floor(Date.now() / 1000);
    expectInvalidToken(await listTools(await mint({ ...goodClaims(), nbf: now + 3600 })));
  });

  it("refuses a token whose contents were changed after signing", async () => {
    const [header, payload, signature] = (await mint(goodClaims())).split(".");
    const claims = JSON.parse(atob(payload!.replaceAll("-", "+").replaceAll("_", "/")));
    const forged = btoa(JSON.stringify({ ...claims, org_id: "someone-elses-company" }))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/, "");
    expectInvalidToken(await listTools(`${header}.${forged}.${signature}`));
  });

  it("refuses a token that doesn't say which app it was issued to (no azp)", async () => {
    const { azp: _azp, ...claims } = goodClaims();
    expectInvalidToken(await listTools(await mint(claims)));
  });

  it("refuses a token that doesn't name a company", async () => {
    const { org_id: _org, ...claims } = goodClaims();
    expectInvalidToken(await listTools(await mint(claims)));
  });

  it("advertises the scopes to ask for in the 401, with offline_access so clients can stay connected", async () => {
    const response = await fetchWorker("http://localhost/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(`scope="${[...STOCKROOM_SCOPES, "offline_access"].join(" ")}"`);
  });

  it("lists our scopes as scopes_supported in the protected resource metadata", async () => {
    const response = await fetchWorker(METADATA_URL);
    const metadata = await response.json<{ scopes_supported?: string[] }>();
    expect(metadata.scopes_supported).toEqual([...STOCKROOM_SCOPES]);
  });
});

describe("scopes: 403 insufficient_scope, then the role check in the database", () => {
  it("refuses every /mcp request from a token without stockroom:read, naming the scope", async () => {
    await seedMembership("admin");
    const answer = await listTools(await mint({ ...goodClaims(), scope: "openid offline_access" }));
    expect(answer.status).toBe(403);
    expect(answer.challenge).toContain('error="insufficient_scope"');
    expect(answer.challenge).toContain(`scope="${SCOPES.read}"`);
  });

  it("lets a read-only token read, and refuses it a tool that changes something with a 403 naming its scope", async () => {
    await seedMembership("admin");
    const token = await mint({ ...goodClaims(), scope: SCOPES.read });
    const read = await call(token, "tools/call", { name: "list_my_companies", arguments: {} });
    expect(read.status).toBe(200);
    expect(read.body).toContain("Lahore Traders");

    const write = await call(token, "tools/call", { name: "update_company_settings", arguments: {} });
    expect(write.status).toBe(403);
    expect(write.challenge).toContain('error="insufficient_scope"');
    expect(write.challenge).toContain(`scope="${SCOPES.admin}"`);
    expect(write.challenge).toContain(`resource_metadata="${METADATA_URL}"`);
    expect(write.challenge).toContain("update_company_settings needs the stockroom:admin scope");
  });

  it("refuses an admin tool to an admin whose token lacks stockroom:admin", async () => {
    await seedMembership("admin");
    const token = await mint({ ...goodClaims(), scope: `${SCOPES.read} ${SCOPES.write}` });
    const answer = await call(token, "tools/call", { name: "remove_member", arguments: { email: "someone@example.com" } });
    expect(answer.status).toBe(403);
    expect(answer.challenge).toContain(`scope="${SCOPES.admin}"`);
  });

  it("still refuses an admin tool to a member whose token carries stockroom:admin: the role decides", async () => {
    await seedMembership("member");
    const answer = await call(await mint(goodClaims()), "tools/call", { name: "remove_member", arguments: { email: "someone@example.com" } });
    // Past the scope check (HTTP 200), the tool itself refuses: the member's role, read from D1 now, isn't admin.
    expect(answer.status).toBe(200);
    expect(answer.body).toContain('"isError":true');
    expect(answer.body.toLowerCase()).toContain("admin");
  });

  it("answers 429 once a person has made 120 requests in a minute, and counts each person on their own", async () => {
    // Step 16: MCP_RATE_LIMIT (wrangler.jsonc), per person per company, checked after the token and the membership.
    await seedMembership("member");
    // Two people of this test's own in o-tok, so no other test's requests count against them.
    const now = new Date().toISOString();
    const [busy, other] = [`u-busy-${crypto.randomUUID().slice(0, 8)}`, `u-other-${crypto.randomUUID().slice(0, 8)}`];
    for (const id of [busy, other]) {
      await env.AUTH_DB.batch([
        env.AUTH_DB.prepare(`insert into "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") values (?, ?, ?, 0, ?, ?)`).bind(id, id, `${id}@example.com`, now, now),
        env.AUTH_DB.prepare(`insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, 'o-tok', ?, 'member', ?)`).bind(`m-${id}`, id, now),
      ]);
    }
    const token = await mint({ ...goodClaims(), sub: busy });
    const statuses: number[] = [];
    for (let i = 0; i < 121; i++) statuses.push((await listTools(token)).status);
    expect(statuses.slice(0, 120).every((s) => s === 200)).toBe(true);
    expect(statuses[120]).toBe(429);

    // Someone else in the same company still gets through.
    expect((await listTools(await mint({ ...goodClaims(), sub: other }))).status).toBe(200);
  });

  it("refuses a removed member with a 403, whatever scopes their token has", async () => {
    await seedMembership("member");
    const token = await mint(goodClaims());
    await env.AUTH_DB.prepare(`delete from "member" where "id" = 'm-tok'`).run();
    const answer = await listTools(token);
    expect(answer.status).toBe(403);
    expect(answer.body).toContain("no longer a member");
  });
});
