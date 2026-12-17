import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { resolveTenant } from "../../src/tenant/context";
import { connect, fetchWorker } from "../helpers";
import { signUp, type Tenants, twoTenants } from "./fixtures";

// The cross-tenant suite, part 3: who the caller is. A user of company A
// tries to become a user of company B: a token naming B, making B the
// session's active company, or a tool that switches. Then a person removed
// from A, or demoted in A, tries to carry on as before.
//
// These start from verified token claims (resolveTenant), the point right
// after requireMcpAuth has checked the token itself (auth.test.ts).

const META = "https://example.com/.well-known/oauth-protected-resource/mcp";
const origin = new URL(env.PUBLIC_URL).origin;

let t: Tenants;
beforeAll(async () => {
  t = await twoTenants("xt-identity");
});

const claims = (userId: string, orgId: string) => ({ sub: userId, org_id: orgId, azp: "test-client" });
const resolve = (userId: string, orgId: string) => resolveTenant(env.AUTH_DB, claims(userId, orgId), META);
const status = async (userId: string, orgId: string) => {
  const result = await resolve(userId, orgId);
  return result.ok ? 200 : result.response.status;
};

const addMember = (userId: string, orgId: string, role: "admin" | "member") =>
  env.AUTH_DB.prepare(`insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, ?, ?)`)
    .bind(`m-${userId}-${orgId}`, orgId, userId, role, new Date().toISOString())
    .run();

describe("switching to a company the user doesn't belong to", () => {
  it("is refused when a token names B for A's admin (403)", async () => {
    expect(await status(t.a.admin.id, t.a.orgId)).toBe(200);
    expect(await status(t.a.admin.id, t.b.orgId)).toBe(403);
  });

  it("is refused when A's admin tries to make B the session's active company", async () => {
    const response = await fetchWorker("http://localhost/api/auth/organization/set-active", {
      method: "POST",
      headers: { cookie: t.a.admin.cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({ organizationId: t.b.orgId }),
    });
    expect(response.ok).toBe(false);
    const active = await env.AUTH_DB.prepare(`select "activeOrganizationId" from "session" where "userId" = ?`).bind(t.a.admin.id).all<{ activeOrganizationId: string | null }>();
    expect(active.results.map((row) => row.activeOrganizationId)).not.toContain(t.b.orgId);
  });

  it("has no tool to do it, and list_my_companies doesn't offer B", async () => {
    const client = await connect(t.a.ctx);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).filter((name) => /switch|active|select_company|change_company|join/.test(name))).toEqual([]);
    const result = await client.callTool({ name: "list_my_companies", arguments: {} });
    expect(JSON.stringify(result)).not.toContain(t.b.name);
    await client.close();
  });
});

describe("access after removal", () => {
  it("ends on the removed person's very next request", async () => {
    const carol = await signUp(`xt-carol-${crypto.randomUUID().slice(0, 8)}@alpha.test`, "Carol");
    await addMember(carol.id, t.a.orgId, "member");
    expect(await status(carol.id, t.a.orgId)).toBe(200);

    const admin = await connect(t.a.ctx);
    const removed = await admin.callTool({ name: "remove_member", arguments: { email: carol.email } });
    expect(removed.isError).toBeFalsy();
    await admin.close();

    // The same (still unexpired) token claims, the next request: refused.
    expect(await status(carol.id, t.a.orgId)).toBe(403);
    // And she can't make A her active company again from the browser.
    const response = await fetchWorker("http://localhost/api/auth/organization/set-active", {
      method: "POST",
      headers: { cookie: carol.cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({ organizationId: t.a.orgId }),
    });
    expect(response.ok).toBe(false);
  });

  it("can't be reached by removing someone from B while acting for A", async () => {
    const admin = await connect(t.a.ctx);
    const result = await admin.callTool({ name: "remove_member", arguments: { email: t.b.member.email } });
    expect(result.isError).toBe(true);
    await admin.close();
    expect(await status(t.b.member.id, t.b.orgId)).toBe(200);
  });
});

describe("access after demotion", () => {
  it("takes admin tools away on the next request", async () => {
    const dan = await signUp(`xt-dan-${crypto.randomUUID().slice(0, 8)}@alpha.test`, "Dan");
    await addMember(dan.id, t.a.orgId, "admin");
    const before = await resolve(dan.id, t.a.orgId);
    expect(before.ok && before.tenant.role).toBe("admin");

    await env.AUTH_DB.prepare(`update "member" set "role" = 'member' where "userId" = ? and "organizationId" = ?`).bind(dan.id, t.a.orgId).run();
    const after = await resolve(dan.id, t.a.orgId);
    if (!after.ok) throw new Error("Dan is still a member, so this should resolve");
    expect(after.tenant.role).toBe("member");

    const client = await connect(after.tenant);
    for (const [name, args] of [
      ["update_company_settings", { sales_threshold: 1 }],
      ["update_company_playbook", { product_terms: ["Demoted admins can't set this"] }],
      ["invite_member", { email: "someone@alpha.test" }],
      ["remove_member", { email: t.a.admin.email }],
      ["list_company_members", {}],
    ] as const) {
      const result = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content?: Array<{ text?: string }> };
      expect(result.isError, name).toBe(true);
      expect(result.content?.map((c) => c.text).join(" "), name).toContain("Forbidden (403)");
    }
    await client.close();
  });
});
