import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { resolveIdentity } from "../src/auth/identity";
import { fetchWorker } from "./helpers";

const METADATA_URL = new URL("/.well-known/oauth-protected-resource/mcp", env.PUBLIC_URL).href;

// A JSON-RPC request, as an MCP client would send it.
const listTools = {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
};

describe("/mcp requires a valid access token", () => {
  it("answers 401 with the discovery pointer when there is no token", async () => {
    const response = await fetchWorker("http://localhost/mcp", listTools);
    expect(response.status).toBe(401);
    // This header is how Claude and ChatGPT find where to sign in (RFC 9728).
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain("resource_metadata=");
    expect(challenge).toContain("/.well-known/oauth-protected-resource");
  });

  it("answers 401 invalid_token for a token that isn't ours", async () => {
    const response = await fetchWorker("http://localhost/mcp", {
      ...listTools,
      headers: { ...listTools.headers, authorization: "Bearer not-a-real-token" },
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("invalid_token");
  });

  it("serves the protected resource metadata the 401 points to", async () => {
    const response = await fetchWorker("http://localhost/.well-known/oauth-protected-resource/mcp");
    expect(response.status).toBe(200);
    const metadata = await response.json<{ resource: string; authorization_servers: string[] }>();
    expect(metadata.resource).toBe(new URL("/mcp", env.PUBLIC_URL).href);
    expect(metadata.authorization_servers).toEqual([new URL("/api/auth", env.PUBLIC_URL).href]);
  });
});

describe("identity from a verified token", () => {
  // One user who belongs to one company. Written straight into D1, as Better
  // Auth would after sign-up, so these tests don't need the sign-in flow.
  beforeEach(async () => {
    const now = new Date().toISOString();
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(
        `insert or replace into "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") values ('u1', 'Ayesha', 'ayesha@example.com', 0, ?, ?)`,
      ).bind(now, now),
      env.AUTH_DB.prepare(
        `insert or replace into "organization" ("id", "name", "slug", "createdAt") values ('o1', 'Karachi Foods', 'karachi-foods', ?)`,
      ).bind(now),
      env.AUTH_DB.prepare(
        `insert or replace into "member" ("id", "organizationId", "userId", "role", "createdAt") values ('m1', 'o1', 'u1', 'member', ?)`,
      ).bind(now),
    ]);
  });

  const claims = { sub: "u1", org_id: "o1", azp: "https://claude.ai/oauth/mcp-oauth-client-metadata" };

  it("gives the user, the company from the token and their current role", async () => {
    const result = await resolveIdentity(env.AUTH_DB, claims, METADATA_URL);
    expect(result).toEqual({
      ok: true,
      identity: { userId: "u1", orgId: "o1", role: "member", clientId: claims.azp },
    });
  });

  it("reads the role on every request, so a promotion takes effect at once", async () => {
    await env.AUTH_DB.prepare(`update "member" set "role" = 'admin' where "id" = 'm1'`).run();
    const result = await resolveIdentity(env.AUTH_DB, claims, METADATA_URL);
    expect(result.ok && result.identity.role).toBe("admin");
  });

  it("refuses with 403 once the user is removed from the company", async () => {
    await env.AUTH_DB.prepare(`delete from "member" where "id" = 'm1'`).run();
    const result = await resolveIdentity(env.AUTH_DB, claims, METADATA_URL);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(403);
  });

  it("refuses a token for a company the user doesn't belong to", async () => {
    const result = await resolveIdentity(env.AUTH_DB, { ...claims, org_id: "someone-elses-company" }, METADATA_URL);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(403);
  });

  it("refuses with 401 a token that names no company", async () => {
    const { org_id: _dropped, ...withoutCompany } = claims;
    const result = await resolveIdentity(env.AUTH_DB, withoutCompany, METADATA_URL);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(401);
      expect(result.response.headers.get("www-authenticate")).toContain(`resource_metadata="${METADATA_URL}"`);
    }
  });
});
