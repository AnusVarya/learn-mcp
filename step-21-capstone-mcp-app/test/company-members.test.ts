import type { Client as McpClient } from "@modelcontextprotocol/client";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAuth } from "../src/auth/auth";
import { resolveTenant } from "../src/tenant/context";
import { connect, fetchWorker, tenant } from "./helpers";

// list_my_companies, invite_member, remove_member and the /accept-invitation
// page (src/company/members.ts, src/auth/pages.ts).
//
// Acme has an admin (Ana) and a member (Mo). Other Co has Olga, and Ana too,
// as a member, so she belongs to two companies.

type ToolResult = { isError?: boolean; content?: unknown; structuredContent?: unknown };
const text = (result: ToolResult) =>
  (result.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("\n");

const ACME = "acme-members";
const OTHER = "other-members";
const INVITEE = "new.person@acme.pk";

const ana = tenant("ana", ACME, "admin");
const mo = tenant("mo", ACME, "member");

let asAna: McpClient;
let asMo: McpClient;

beforeAll(async () => {
  const now = new Date().toISOString();
  const user = (id: string, name: string, email: string) =>
    env.AUTH_DB.prepare(
      `insert or replace into "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") values (?, ?, ?, 0, ?, ?)`,
    ).bind(id, name, email, now, now);
  const org = (id: string, name: string) =>
    env.AUTH_DB.prepare(`insert or replace into "organization" ("id", "name", "slug", "createdAt") values (?, ?, ?, ?)`).bind(id, name, id, now);
  const member = (id: string, orgId: string, userId: string, role: string) =>
    env.AUTH_DB.prepare(
      `insert or replace into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, ?, ?)`,
    ).bind(id, orgId, userId, role, now);
  await env.AUTH_DB.batch([
    user("ana", "Ana", "ana@acme.pk"),
    user("mo", "Mo", "mo@acme.pk"),
    user("olga", "Olga", "olga@other.pk"),
    org(ACME, "Acme Traders"),
    org(OTHER, "Other Co"),
    member("m-ana", ACME, "ana", "admin"),
    member("m-mo", ACME, "mo", "member"),
    member("m-olga", OTHER, "olga", "admin"),
    member("m-ana-other", OTHER, "ana", "member"),
  ]);
  asAna = await connect(ana);
  asMo = await connect(mo);
});
afterAll(async () => {
  await asAna?.close();
  await asMo?.close();
});

const call = async (client: McpClient, name: string, args: Record<string, unknown> = {}) =>
  (await client.callTool({ name, arguments: args })) as ToolResult;

const invitations = async (orgId: string) =>
  (
    await env.AUTH_DB.prepare(`select "id", "email", "role", "status", "inviterId" from "invitation" where "organizationId" = ? order by "createdAt"`)
      .bind(orgId)
      .all<{ id: string; email: string; role: string; status: string; inviterId: string }>()
  ).results;

describe("list_my_companies", () => {
  it("lists every company the user is in, marks this connection's, and says how to switch", async () => {
    const result = await call(asAna, "list_my_companies");
    expect(result.structuredContent).toMatchObject({
      companies: [
        { name: "Acme Traders", role: "admin", current: true },
        { name: "Other Co", role: "member", current: false },
      ],
    });
    expect(text(result)).toContain("connect again");
  });

  it("is the only company tool that reads other companies, and no tool switches company", async () => {
    const { tools } = await asAna.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["list_my_companies", "get_company_settings", "update_company_settings", "invite_member", "remove_member"]));
    expect(names.filter((n) => /switch|set_active|select_company|change_company/.test(n))).toEqual([]);
  });
});

describe("invite_member", () => {
  it("refuses a member with a 403 and saves nothing", async () => {
    const result = await call(asMo, "invite_member", { email: INVITEE });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Forbidden (403)");
    expect(await invitations(ACME)).toEqual([]);
  });

  it("invites for an admin, in the admin's own company, and returns a link to share", async () => {
    const result = await call(asAna, "invite_member", { email: INVITEE });
    expect(result.isError).toBeFalsy();
    const out = result.structuredContent as { status: string; link: string; role: string };
    expect(out).toMatchObject({ status: "invited", role: "member" });
    const [row] = await invitations(ACME);
    expect(row).toMatchObject({ email: INVITEE, role: "member", status: "pending", inviterId: "ana" });
    expect(out.link).toContain(`/accept-invitation?id=${row!.id}`);
    expect(await invitations(OTHER)).toEqual([]);
  });

  it("returns the same invitation when asked again, with the role asked for now", async () => {
    const result = await call(asAna, "invite_member", { email: "New.Person@ACME.pk", role: "admin" });
    expect(result.structuredContent).toMatchObject({ status: "already_invited", role: "admin" });
    const rows = await invitations(ACME);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ email: INVITEE, role: "admin" });
  });

  it("refuses someone who is already a member", async () => {
    const result = await call(asAna, "invite_member", { email: "mo@acme.pk" });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("already a member");
  });
});

describe("remove_member", () => {
  it("refuses a member with a 403", async () => {
    const result = await call(asMo, "remove_member", { email: "ana@acme.pk" });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Forbidden (403)");
  });

  it("can't reach someone in another company", async () => {
    const result = await call(asAna, "remove_member", { email: "olga@other.pk" });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("isn't a member of this company");
    const olga = await env.AUTH_DB.prepare(`select 1 from "member" where "id" = 'm-olga'`).first();
    expect(olga).not.toBeNull();
  });

  it("won't let an admin remove themselves", async () => {
    const result = await call(asAna, "remove_member", { email: "ana@acme.pk" });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("can't remove themselves");
  });

  it("removes a member, who is refused on their very next request", async () => {
    // Before: Mo's token claims resolve to a tenant context.
    const claims = { sub: "mo", org_id: ACME, azp: "test-client" };
    expect((await resolveTenant(env.AUTH_DB, claims, "https://example.com/meta")).ok).toBe(true);

    const result = await call(asAna, "remove_member", { email: "mo@acme.pk" });
    expect(result.structuredContent).toEqual({ removed: true, email: "mo@acme.pk", formerRole: "member" });

    // After: the same claims, the same unexpired token, refused with 403.
    const after = await resolveTenant(env.AUTH_DB, claims, "https://example.com/meta");
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.response.status).toBe(403);
    // And removing them again changes nothing.
    expect(text(await call(asAna, "remove_member", { email: "mo@acme.pk" }))).toContain("isn't a member");
  });
});

describe("accepting an invitation on /accept-invitation", () => {
  const origin = new URL(env.PUBLIC_URL).origin;

  /** Signs up through Better Auth and returns the session cookie, as a browser would hold it. */
  async function signUp(email: string): Promise<string> {
    const response = await getAuth().api.signUpEmail({
      body: { name: email.split("@")[0]!, email, password: "a long test password" },
      asResponse: true,
    });
    expect(response.ok).toBe(true);
    return response.headers
      .getSetCookie()
      .map((cookie) => cookie.split(";")[0])
      .join("; ");
  }

  const invitationId = async () => (await invitations(ACME))[0]!.id;
  const openPage = async (cookie?: string) =>
    fetchWorker(`http://localhost/accept-invitation?id=${await invitationId()}`, { headers: cookie ? { cookie } : {} });
  const accept = async (cookie: string) =>
    fetchWorker("http://localhost/api/auth/organization/accept-invitation", {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({ invitationId: await invitationId() }),
    });

  it("refuses a made-up or unknown invitation", async () => {
    expect((await fetchWorker("http://localhost/accept-invitation?id=not-a-real-invitation")).status).toBe(400);
  });

  it("asks a visitor who isn't signed in to sign in", async () => {
    const page = await openPage();
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Sign in with the email address the invitation was sent to");
  });

  it("refuses someone signed in with another address, without showing the invited one", async () => {
    const cookie = await signUp("stranger@elsewhere.pk");
    const page = await openPage(cookie);
    expect(page.status).toBe(403);
    expect(await page.text()).not.toContain(INVITEE);
    expect((await accept(cookie)).status).toBe(403); // and the plugin refuses it too
  });

  it("refuses the right address while it isn't verified, on the page and in the plugin", async () => {
    const cookie = await signUp(INVITEE);
    const page = await openPage(cookie);
    expect(page.status).toBe(403);
    // The page escapes the apostrophe in "hasn't" (&#39;), so match the words around it.
    expect(await page.text()).toContain("been verified");
    expect((await accept(cookie)).status).toBe(403);
    expect(await env.AUTH_DB.prepare(`select 1 from "member" m join "user" u on u."id" = m."userId" where u."email" = ? and m."organizationId" = ?`).bind(INVITEE, ACME).first()).toBeNull();
  });

  it("lets the invited, verified address join with the invited role", async () => {
    // Stands in for verification, which this server can't do (TENANCY.md).
    await env.AUTH_DB.prepare(`update "user" set "emailVerified" = 1 where "email" = ?`).bind(INVITEE).run();
    const response = await getAuth().api.signInEmail({ body: { email: INVITEE, password: "a long test password" }, asResponse: true });
    const cookie = response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

    const page = await openPage(cookie);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Join Acme Traders?");

    expect((await accept(cookie)).status).toBe(200);
    const joined = await env.AUTH_DB.prepare(
      `select m."role" from "member" m join "user" u on u."id" = m."userId" where u."email" = ? and m."organizationId" = ?`,
    )
      .bind(INVITEE, ACME)
      .first<{ role: string }>();
    expect(joined?.role).toBe("admin");
    expect((await invitations(ACME))[0]?.status).toBe("accepted");
  });
});
