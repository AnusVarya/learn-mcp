import type { Client as McpClient } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db/client";
import { connect, tenant } from "./helpers";

// get_company_settings and update_company_settings (src/company/settings.ts):
// one row per company in Neon, under row-level security.

type ToolResult = { isError?: boolean; content?: unknown; structuredContent?: unknown };
const text = (result: ToolResult) =>
  (result.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("\n");

const id = crypto.randomUUID().slice(0, 8);
const A = `settings-a-${id}`;
const B = `settings-b-${id}`;
const managerA = tenant(`admin-${A}`, A, "admin");
const staffA = tenant(`member-${A}`, A, "member");
const managerB = tenant(`admin-${B}`, B, "admin");

let asManagerA: McpClient;
let asStaffA: McpClient;
let asManagerB: McpClient;
beforeAll(async () => {
  [asManagerA, asStaffA, asManagerB] = await Promise.all([connect(managerA), connect(staffA), connect(managerB)]);
});
afterAll(async () => {
  await Promise.all([asManagerA, asStaffA, asManagerB].map((c) => c?.close()));
});

const call = async (client: McpClient, name: string, args: Record<string, unknown> = {}) =>
  (await client.callTool({ name, arguments: args })) as ToolResult;
const PKR = { currency: "PKR", time_zone: "Asia/Karachi" };

describe("company settings", () => {
  it("say plainly that they aren't set up yet, instead of using a default", async () => {
    const result = await call(asStaffA, "get_company_settings");
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("haven't been set up");
  });

  it("can't be changed by staff (403)", async () => {
    const result = await call(asStaffA, "update_company_settings", PKR);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Forbidden (403)");
    expect((await call(asStaffA, "get_company_settings")).isError).toBe(true);
  });

  it("need both fields the first time", async () => {
    const result = await call(asManagerA, "update_company_settings", { currency: "PKR" });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("time_zone");
  });

  it("refuse a value that isn't valid", async () => {
    for (const bad of [{ ...PKR, currency: "rupees" }, { ...PKR, time_zone: "Mars/Olympus" }]) {
      expect((await call(asManagerA, "update_company_settings", bad)).isError, JSON.stringify(bad)).toBe(true);
    }
  });

  it("are saved by a manager, read by everyone, and changed one field at a time", async () => {
    expect((await call(asManagerA, "update_company_settings", PKR)).structuredContent).toMatchObject(PKR);
    expect((await call(asStaffA, "get_company_settings")).structuredContent).toMatchObject(PKR);
    const changed = await call(asManagerA, "update_company_settings", { currency: "AED" });
    expect(changed.structuredContent).toMatchObject({ currency: "AED", time_zone: "Asia/Karachi" });
  });

  it("are each company's own", async () => {
    expect((await call(asManagerB, "get_company_settings")).isError).toBe(true);
    await call(asManagerB, "update_company_settings", { currency: "USD", time_zone: "Europe/London" });
    expect((await call(asManagerB, "get_company_settings")).structuredContent).toMatchObject({ currency: "USD" });
    expect((await call(asStaffA, "get_company_settings")).structuredContent).toMatchObject({ currency: "AED" });
  });

  it("can't be read or written across companies, even by SQL that forgets to filter", async () => {
    // As company A: an unfiltered query sees only A's row, and a write for B is refused.
    const seen = await forTenant(managerA, async (db) => (await db.query<{ org_id: string }>("SELECT org_id FROM company_settings")).rows);
    expect(seen).toEqual([{ org_id: A }]);
    const write = forTenant(
      managerA,
      (db) => db.query("UPDATE company_settings SET currency = 'EUR' WHERE org_id = $1 RETURNING org_id", [B]).then((r) => r.rows),
      { write: true },
    );
    expect(await write).toEqual([]);
    const plant = forTenant(
      managerA,
      (db) => db.query("INSERT INTO company_settings (org_id, currency, time_zone, updated_by) VALUES ('planted', 'PKR', 'Asia/Karachi', 'u')"),
      { write: true },
    );
    await expect(plant).rejects.toMatchObject({ code: "42501" });
  });
});
