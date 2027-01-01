import type { Client as McpClient } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SAMPLES, seedCompany } from "../scripts/sample-data";
import { forTenant } from "../src/db/client";
import { connect, tenant } from "./helpers";
import { asOwnerFor } from "./pg";

// One company can never see or change another's data. Company A holds sample 1
// and company B sample 2 (scripts/sample-data.ts). They share a SKU (OIL-5L),
// a supplier name (Indus Foods) and order numbers, which is what would expose a
// query that forgot the company.

const id = crypto.randomUUID().slice(0, 8);
const A = `iso-a-${id}`;
const B = `iso-b-${id}`;
const managerA = tenant(`manager-${A}`, A, "admin");
const managerB = tenant(`manager-${B}`, B, "admin");
/** Text that only company B's rows hold. */
const B_ONLY = ["Corn Oil", "Medjool", "DATES-1KG", "WATER-12", "Creek Wholesale", "gulf@indusfoods.example", "Advance"];

type Result = { isError?: boolean; content: Array<{ text?: string }>; structuredContent?: Record<string, unknown> };
let asA: McpClient;
let asB: McpClient;
const call = async (client: McpClient, name: string, args: Record<string, unknown> = {}) =>
  (await client.callTool({ name, arguments: args })) as Result;
const everything = (r: Result) => JSON.stringify(r);
const key = () => crypto.randomUUID();

/** Everything company B has, to show that nothing A did changed it. */
const snapshotOfB = async () =>
  JSON.stringify([
    (await call(asB, "find_products", { include_archived: true })).structuredContent,
    (await call(asB, "list_suppliers")).structuredContent,
    (await call(asB, "get_purchase_order", { po_number: 1 })).structuredContent,
  ]);

beforeAll(async () => {
  await asOwnerFor(A, (db) => seedCompany(db, A, SAMPLES[0]!));
  await asOwnerFor(B, (db) => seedCompany(db, B, SAMPLES[1]!));
  // One reminder each, so the table below has a row of both companies to hide.
  for (const org of [A, B]) {
    await asOwnerFor(org, (db) => db.query("INSERT INTO purchase_order_reminders (org_id, po_number, kind, level) VALUES ($1, 1, 'approval', 'reminder')", [org]));
  }
  [asA, asB] = await Promise.all([connect(managerA), connect(managerB)]);
});
afterAll(async () => {
  await Promise.all([asA?.close(), asB?.close()]);
});

describe("reading", () => {
  const reads: Array<[string, Record<string, unknown>]> = [
    ["find_products", { include_archived: true }],
    ["get_stock_levels", {}],
    ["get_stock_levels", { low_only: true }],
    ["get_product", { sku: "OIL-5L" }],
    ["list_suppliers", {}],
    ["list_purchase_orders", {}],
    ["get_purchase_order", { po_number: 1 }],
    ["get_company_settings", {}],
    ["open_reorder_form", {}],
    ["open_reorder_form", { supplier: "Creek Wholesale" }],
    ["show_inventory_dashboard", {}],
  ];
  it.each(reads)("%s %j shows company A nothing of B's", async (name, args) => {
    const result = await call(asA, name, args);
    expect(result.isError ?? false).toBe(false);
    for (const marker of B_ONLY) expect(everything(result)).not.toContain(marker);
  });

  it("the same SKU is each company's own product", async () => {
    expect((await call(asA, "get_product", { sku: "OIL-5L" })).structuredContent).toMatchObject({ name: "Sunflower Oil 5L", on_hand: 12 });
    expect((await call(asB, "get_product", { sku: "OIL-5L" })).structuredContent).toMatchObject({ name: "Corn Oil 5L", on_hand: 30 });
  });

  it("asking by name for something of B's finds nothing", async () => {
    expect((await call(asA, "get_product", { sku: "DATES-1KG" })).isError).toBe(true);
    expect((await call(asA, "find_products", { query: "Dates" })).structuredContent).toMatchObject({ products: [] });
    expect((await call(asA, "list_purchase_orders", { supplier: "Creek Wholesale" })).structuredContent).toMatchObject({ orders: [] });
  });
});

describe("writing", () => {
  it("can't touch B's product, supplier or order, and leaves B exactly as it was", async () => {
    const before = await snapshotOfB();
    const refused: Array<[string, Record<string, unknown>]> = [
      ["record_stock_movement", { sku: "DATES-1KG", kind: "issue", quantity: 1, reason: "x", request_key: key() }],
      ["record_stock_count", { sku: "DATES-1KG", counted: 0, request_key: key() }],
      ["update_product", { sku: "DATES-1KG", name: "Taken" }],
      ["update_supplier", { supplier: "Creek Wholesale", notes: "Taken" }],
      ["set_supplier_price", { supplier: "Creek Wholesale", sku: "OIL-5L", unit_cost: 1 }],
      ["create_purchase_order", { supplier: "Creek Wholesale", lines: [{ sku: "DATES-1KG", quantity: 1 }], request_key: key() }],
    ];
    for (const [name, args] of refused) {
      expect((await call(asA, name, args)).isError, name).toBe(true);
    }
    // Names both companies have: the write lands in A only.
    await call(asA, "record_stock_movement", { sku: "OIL-5L", kind: "receipt", quantity: 5, reason: "x", request_key: key() });
    await call(asA, "update_supplier", { supplier: "Indus Foods", payment_terms: "Net 45" });
    await call(asA, "set_supplier_price", { supplier: "Indus Foods", sku: "OIL-5L", unit_cost: 2500 });
    expect((await call(asA, "approve_purchase_order", { po_number: 1 })).structuredContent).toMatchObject({ status: "approved" });
    expect((await call(asA, "cancel_purchase_order", { po_number: 1, reason: "x" })).structuredContent).toMatchObject({ status: "cancelled" });
    expect(await snapshotOfB()).toBe(before);
  });

  it("the same request_key in two companies is two different actions", async () => {
    const request_key = key();
    const move = { sku: "OIL-5L", kind: "receipt", quantity: 1, reason: "x", request_key };
    expect((await call(asA, "record_stock_movement", move)).structuredContent).toMatchObject({ already_recorded: false });
    expect((await call(asB, "record_stock_movement", move)).structuredContent).toMatchObject({ already_recorded: false });
  });
});

describe("the database itself", () => {
  const TABLES = ["categories", "products", "suppliers", "supplier_products", "purchase_orders", "purchase_order_lines", "purchase_order_reminders", "stock_movements", "stock_levels"];

  it.each(TABLES)("%s gives an unfiltered query only the current company's rows", async (table) => {
    const rows = await forTenant(managerA, async (db) => (await db.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM ${table}`)).rows);
    expect(rows).toEqual([{ org_id: A }]);
  });

  it("refuses a row written for another company, and one that points at another company's row", async () => {
    const plant = forTenant(managerA, (db) => db.query("INSERT INTO categories (org_id, name) VALUES ($1, 'planted')", [B]), { write: true });
    await expect(plant).rejects.toMatchObject({ code: "42501" });
    // A's row naming B's product ID: the foreign key includes the company, so it finds nothing.
    const bProduct = await asOwnerFor(B, async (db) => {
      return (await db.query<{ product_id: string }>("SELECT product_id FROM products WHERE org_id = $1 AND sku = 'DATES-1KG'", [B])).rows[0]!.product_id;
    });
    const cross = forTenant(
      managerA,
      (db) =>
        db.query(
          "INSERT INTO stock_movements (org_id, product_id, kind, quantity, reason, request_key, created_by) VALUES ($1, $2, 'receipt', 1, 'x', 'cross-company', 'u')",
          [A, bProduct],
        ),
      { write: true },
    );
    await expect(cross).rejects.toMatchObject({ code: "23503" });
  });
});
