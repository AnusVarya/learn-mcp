import type { Client as McpClient } from "@modelcontextprotocol/client";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tenantKey } from "../src/tenant/keys";
import { connect, tenant } from "./helpers";
import { asOwnerFor } from "./pg";

// get_company_settings and update_company_settings (src/company/settings.ts):
// stored in Neon under row-level security, in each company's own database,
// cached in KV under org:<orgId>:settings, with the cache cleared on update.

type ToolResult = { isError?: boolean; content?: unknown; structuredContent?: unknown };
const text = (result: ToolResult) =>
  (result.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("\n");

const id = crypto.randomUUID().slice(0, 8);
const A = `settings-a-${id}`; // shared tier
const B = `settings-b-${id}`; // shared tier, a second company
const D = `settings-d-${id}`; // dedicated tier (the run's stockroom_enterprise database)

const adminA = tenant(`admin-${A}`, A, "admin");
const memberA = tenant(`member-${A}`, A, "member");
const adminB = tenant(`admin-${B}`, B, "admin");
const adminD = tenant(`admin-${D}`, D, "admin", "dedicated");

let asAdminA: McpClient;
let asMemberA: McpClient;
let asAdminB: McpClient;
let asAdminD: McpClient;
beforeAll(async () => {
  [asAdminA, asMemberA, asAdminB, asAdminD] = await Promise.all([connect(adminA), connect(memberA), connect(adminB), connect(adminD)]);
});
afterAll(async () => {
  await Promise.all([asAdminA, asMemberA, asAdminB, asAdminD].map((c) => c?.close()));
});

const call = async (client: McpClient, name: string, args: Record<string, unknown> = {}) =>
  (await client.callTool({ name, arguments: args })) as ToolResult;
const PKR = { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 250000 };

describe("company settings", () => {
  it("say plainly that they aren't set up yet, instead of using a default", async () => {
    const result = await call(asMemberA, "get_company_settings");
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("haven't been set up");
  });

  it("can't be changed by a member (403)", async () => {
    const result = await call(asMemberA, "update_company_settings", PKR);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Forbidden (403)");
    expect((await call(asMemberA, "get_company_settings")).isError).toBe(true); // still not set
  });

  it("need all three fields the first time", async () => {
    const result = await call(asAdminA, "update_company_settings", { currency: "PKR" });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("fiscal_year_start_month");
    expect(text(result)).toContain("sales_threshold");
  });

  it("refuse a value that isn't valid", async () => {
    for (const bad of [{ ...PKR, currency: "rupees" }, { ...PKR, fiscal_year_start_month: 13 }, { ...PKR, sales_threshold: -1 }]) {
      expect((await call(asAdminA, "update_company_settings", bad)).isError, JSON.stringify(bad)).toBe(true);
    }
  });

  it("are saved by an admin and read by every member", async () => {
    const saved = await call(asAdminA, "update_company_settings", PKR);
    expect(saved.isError).toBeFalsy();
    expect(saved.structuredContent).toMatchObject(PKR);
    const read = await call(asMemberA, "get_company_settings");
    expect(read.structuredContent).toMatchObject({ ...PKR, fiscal_year_starts: "July" });
  });

  it("are cached under the company's own key, and the cache is cleared on update", async () => {
    await call(asMemberA, "get_company_settings");
    const key = tenantKey(adminA, "settings");
    expect(key).toBe(`org:${A}:settings`);
    expect(await env.CONFIG.get(key, "json")).toMatchObject(PKR);

    const changed = await call(asAdminA, "update_company_settings", { sales_threshold: 500000 });
    expect(changed.structuredContent).toMatchObject({ ...PKR, sales_threshold: 500000 });
    expect(await env.CONFIG.get(key)).toBeNull(); // cleared, not left stale

    const read = await call(asMemberA, "get_company_settings");
    expect(read.structuredContent).toMatchObject({ currency: "PKR", sales_threshold: 500000 });
    expect(await env.CONFIG.get(key, "json")).toMatchObject({ sales_threshold: 500000 });
  });

  it("ignore a cache entry that doesn't fit the schema, and read Neon instead", async () => {
    await env.CONFIG.put(tenantKey(adminA, "settings"), JSON.stringify({ currency: 1 }));
    const read = await call(asMemberA, "get_company_settings");
    expect(read.structuredContent).toMatchObject({ currency: "PKR", sales_threshold: 500000 });
  });

  it("are each company's own: B sees none of A's, and its own once set", async () => {
    expect((await call(asAdminB, "get_company_settings")).isError).toBe(true);
    await call(asAdminB, "update_company_settings", { currency: "USD", fiscal_year_start_month: 1, sales_threshold: 1000 });
    expect((await call(asAdminB, "get_company_settings")).structuredContent).toMatchObject({ currency: "USD" });
    expect((await call(asMemberA, "get_company_settings")).structuredContent).toMatchObject({ currency: "PKR" });
    expect(await env.CONFIG.get(tenantKey(adminB, "settings"), "json")).toMatchObject({ currency: "USD" });
  });

  it("live in a dedicated company's own database, not the shared one", async () => {
    await call(asAdminD, "update_company_settings", { currency: "AED", fiscal_year_start_month: 4, sales_threshold: 75000 });
    const count = (database: "shared" | "enterprise") =>
      asOwnerFor(
        D,
        async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM public.tenant_settings WHERE org_id = $1", [D])).rows[0]?.n,
        database,
      );
    expect(await count("enterprise")).toBe(1);
    expect(await count("shared")).toBe(0);
    expect((await call(asAdminD, "get_company_settings")).structuredContent).toMatchObject({ currency: "AED" });
  });
});
