import type { Client as McpClient } from "@modelcontextprotocol/client";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { COMPARISON_NAMES } from "../src/sales/comparisons";
import { hasRole, resolveTenant } from "../src/tenant/context";
import { connect, tenant } from "./helpers";
import { B_ONLY, type Companies, twoCompanies } from "./matrix";

// The tenant context (src/tenant/context.ts): built once per request from the
// verified token's claims plus a fresh look at the membership table.
//
// These tests start from the claims, the point right after requireMcpAuth has
// checked the token's signature, issuer, audience and expiry (auth.test.ts
// covers that part). Minting real signed tokens would mean running the whole
// OAuth flow in every test. Over HTTP, /mcp always runs both steps in order.

const METADATA_URL = new URL("/.well-known/oauth-protected-resource/mcp", env.PUBLIC_URL).href;
const CLIENT = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const claims = { sub: "u1", org_id: "o1", azp: CLIENT };

type ToolResult = { isError?: boolean; content?: unknown; structuredContent?: unknown };
const text = (result: ToolResult) =>
  (result.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("\n");
const everything = (result: ToolResult) => `${text(result)}\n${JSON.stringify(result.structuredContent ?? null)}`;

/** One user (u1) in one company (o1) with `role`, written straight into D1 as Better Auth would. */
async function seedMembership(role: "admin" | "member") {
  const now = new Date().toISOString();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(
      `insert or replace into "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") values ('u1', 'Ayesha', 'ayesha@example.com', 0, ?, ?)`,
    ).bind(now, now),
    env.AUTH_DB.prepare(
      `insert or replace into "organization" ("id", "name", "slug", "createdAt") values ('o1', 'Karachi Foods', 'karachi-foods', ?)`,
    ).bind(now),
    env.AUTH_DB.prepare(
      `insert or replace into "member" ("id", "organizationId", "userId", "role", "createdAt") values ('m1', 'o1', 'u1', ?, ?)`,
    ).bind(role, now),
  ]);
}

/** Resolves the claims as /mcp would, and fails the test if they're refused. */
async function resolveOk(c: Record<string, unknown> = claims) {
  const result = await resolveTenant(env.AUTH_DB, c, METADATA_URL);
  if (!result.ok) throw new Error(`Expected a tenant context, got HTTP ${result.response.status}`);
  return result.tenant;
}

describe("resolving the tenant context from a verified token", () => {
  beforeEach(() => seedMembership("member"));

  it("gives the company from the token, the user, their current role and the tier", async () => {
    // o1 has no tenants row, so it's on the shared tier (tenant-router.test.ts).
    const ctx = await resolveOk();
    expect(ctx).toEqual({
      orgId: "o1",
      userId: "u1",
      role: "member",
      tier: "shared",
      database: "HYPERDRIVE",
      clientId: CLIENT,
      requestId: expect.any(String),
    });
  });

  it("is built fresh for each request, with its own request ID", async () => {
    const [first, second] = await Promise.all([resolveOk(), resolveOk()]);
    expect(first.requestId).not.toBe(second.requestId);
  });

  it("reads the role on every request, so a promotion takes effect at once", async () => {
    await env.AUTH_DB.prepare(`update "member" set "role" = 'admin' where "id" = 'm1'`).run();
    expect((await resolveOk()).role).toBe("admin");
  });

  it("refuses with 403 a removed member's token, on their very next request", async () => {
    // The token is still valid: it names u1 and o1 and hasn't expired.
    expect((await resolveOk()).orgId).toBe("o1");
    await env.AUTH_DB.prepare(`delete from "member" where "id" = 'm1'`).run();
    const result = await resolveTenant(env.AUTH_DB, claims, METADATA_URL);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(403);
  });

  it("refuses with 403 a token for a company the user doesn't belong to", async () => {
    const result = await resolveTenant(env.AUTH_DB, { ...claims, org_id: "someone-elses-company" }, METADATA_URL);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(403);
  });

  it("refuses a role it doesn't know, instead of guessing", async () => {
    await env.AUTH_DB.prepare(`update "member" set "role" = 'owner' where "id" = 'm1'`).run();
    const result = await resolveTenant(env.AUTH_DB, claims, METADATA_URL);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(403);
  });

  it("refuses with 401 a token that names no company, or an empty one", async () => {
    const { org_id: _dropped, ...withoutCompany } = claims;
    for (const c of [withoutCompany, { ...claims, org_id: "" }, { ...claims, sub: "" }]) {
      const result = await resolveTenant(env.AUTH_DB, c, METADATA_URL);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.response.status).toBe(401);
        expect(result.response.headers.get("www-authenticate")).toContain(`resource_metadata="${METADATA_URL}"`);
      }
    }
  });
});

describe("the role decides what a call may do", () => {
  it("lets an admin do what a member can, but not the other way round", () => {
    expect(hasRole({ role: "admin" }, "admin")).toBe(true);
    expect(hasRole({ role: "admin" }, "member")).toBe(true);
    expect(hasRole({ role: "member" }, "member")).toBe(true);
    expect(hasRole({ role: "member" }, "admin")).toBe(false);
  });

  it("takes an admin tool away from a demoted admin on their next call", async () => {
    await seedMembership("admin");

    // Request 1: still an admin, so the admin-only tool works.
    const before = await connect(await resolveOk());
    const allowed = (await before.callTool({ name: "list_company_members", arguments: {} })) as ToolResult;
    expect(allowed.isError).toBeFalsy();
    await before.close();

    // An admin of o1 demotes them. Their token doesn't change.
    await env.AUTH_DB.prepare(`update "member" set "role" = 'member' where "id" = 'm1'`).run();

    // Request 2, same token claims: the role is read again, and the tool refuses.
    const after = await connect(await resolveOk());
    const refused = (await after.callTool({ name: "list_company_members", arguments: {} })) as ToolResult;
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("Forbidden (403)");
    expect(text(refused)).not.toContain("ayesha@example.com");
    await after.close();
  });
});

describe("no tool takes the company or the user from its arguments", () => {
  // Names a model might try, in any casing.
  const FORBIDDEN = /^(org|orgid|org_id|organization|organizationid|organization_id|company|companyid|company_id|tenant|tenantid|tenant_id|user|userid|user_id)$/i;

  /** Every property name anywhere in a JSON Schema, including nested objects and array items. */
  function propertyNames(schema: unknown): string[] {
    if (typeof schema !== "object" || schema === null) return [];
    const names: string[] = [];
    for (const [key, value] of Object.entries(schema)) {
      if (key === "properties" && typeof value === "object" && value !== null) names.push(...Object.keys(value));
      names.push(...propertyNames(value));
    }
    return names;
  }

  let companies: Companies;
  let asA: McpClient;
  beforeAll(async () => {
    companies = await twoCompanies("argcheck");
    asA = await connect(tenant(`user-${companies.a}`, companies.a, "admin"));
  });
  afterAll(async () => {
    await asA?.close();
  });

  it("has no input field that could name a company or a user", async () => {
    const { tools } = await asA.listTools();
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      const bad = propertyNames(tool.inputSchema).filter((name) => FORBIDDEN.test(name));
      expect(bad, `${tool.name} takes ${bad.join(", ")}`).toEqual([]);
    }
  });

  it("never reaches the company an argument names", async () => {
    // Company A calls every tool, adding arguments that name company B.
    // Whether the server refuses the extra arguments or ignores them, nothing
    // of B's may come back: the company comes from the tenant context alone.
    const otherCompany = {
      org_id: companies.b,
      orgId: companies.b,
      company_id: companies.b,
      tenant_id: companies.b,
      user_id: `user-${companies.b}`,
    };
    const calls: Array<[string, Record<string, unknown>]> = [
      ["describe_schema", {}],
      ["answer_business_question", { question: "top_customers" }],
      ["compare_designs", { question: COMPARISON_NAMES[0] }],
      ["list_orders", {}],
      ["list_orders", { customer: B_ONLY.name }],
      ["get_sales_summary", { group_by: "customer" }],
      ["list_company_members", {}],
    ];
    for (const [name, args] of calls) {
      const result = (await asA.callTool({ name, arguments: { ...args, ...otherCompany } })) as ToolResult;
      const seen = everything(result);
      expect(seen, `${name} showed B's customer`).not.toContain(B_ONLY.name);
      expect(seen, `${name} showed B's order`).not.toContain(B_ONLY.orderId);
    }
  });

  it("can't write into the company an argument names", async () => {
    // B Only Traders is a customer of B's only. If org_id moved the write to
    // B, this order would be accepted there; instead A can't find the customer.
    const result = (await asA.callTool({
      name: "create_order",
      arguments: { customer: B_ONLY.name, lines: [{ product: "Saffron 1g", quantity: 1 }], org_id: companies.b },
    })) as ToolResult;
    expect(result.isError).toBe(true);
    expect(everything(result)).not.toContain(B_ONLY.orderId);
  });
});
