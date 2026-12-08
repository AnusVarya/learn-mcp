import type { Client as McpClient } from "@modelcontextprotocol/client";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyDemoCompany } from "../scripts/seed-demo";
import type { Identity } from "../src/auth/identity";
import { forTenant } from "../src/db/client";
import { createOrder } from "../src/sales/create-order";
import { connect } from "./helpers";
import { asOwnerFor } from "./pg";

// create_order writes, so these tests use a company of their own, a copy of
// the demo company made (and kept) for this run, and never touch the demo
// company's 175 orders that other test files count.

const company = `orders-test-${crypto.randomUUID().slice(0, 8)}`;
const shop: Identity = { userId: "user-shop", orgId: company, role: "member", clientId: "test-client" };
const otherCompany: Identity = { userId: "user-other", orgId: "other-company", role: "admin", clientId: "test-client" };

type ToolResult = { isError?: boolean; content?: unknown; structuredContent?: unknown };
type Created = {
  order_id: string;
  order_date: string;
  customer: string;
  customer_email: string;
  city: string;
  lines: Array<{ product: string; quantity: number; unit_price: number; line_total: number }>;
  units: number;
  total: number;
};
const text = (result: ToolResult) =>
  (result.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("\n");

/** Runs SQL as the owner role for this test's company, and keeps the result. */
const asOwner = <T>(work: (db: Client) => Promise<T>) => asOwnerFor(company, work);
const orderCount = () =>
  asOwner(async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [company])).rows[0]?.n);

let client: McpClient;
let other: McpClient;
beforeAll(async () => {
  await asOwner((db) => copyDemoCompany(db, company));
  client = await connect(shop);
  other = await connect(otherCompany);
});
afterAll(async () => {
  await client.close();
  await other.close();
});

const create = async (args: Record<string, unknown>, as = client) =>
  (await as.callTool({ name: "create_order", arguments: args })) as ToolResult;

describe("create_order", () => {
  it("is marked as a write that adds, isn't safe to repeat, and takes no price", async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "create_order");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(JSON.stringify(tool?.inputSchema)).not.toMatch(/"(unit_)?price"\s*:/);
  });

  it("creates the order and its lines at today's list prices, with the next order number", async () => {
    const result = await create({
      customer: "gulshan mart", // any case
      order_date: "2026-11-30",
      lines: [
        { product: "Sunflower Oil 5L", quantity: 2 },
        { product: "basmati rice 5kg", quantity: 1 }, // any case
      ],
    });
    expect(result.isError).toBeFalsy();
    const order = result.structuredContent as Created;
    expect(order).toMatchObject({ order_id: "SO-10176", order_date: "2026-11-30", customer: "Gulshan Mart", city: "Hyderabad" });
    // Sunflower Oil 5L's list price is 3150.00 today (it was 2950.00 on older orders).
    expect(order.lines.find((l) => l.product === "Sunflower Oil 5L")).toEqual({
      product: "Sunflower Oil 5L",
      quantity: 2,
      unit_price: 3150,
      line_total: 6300,
    });
    expect(order.total).toBeCloseTo(order.lines.reduce((sum, l) => sum + l.line_total, 0), 2);

    // It's in the database, newest first in list_orders.
    const page = (await client.callTool({ name: "list_orders", arguments: { limit: 1 } })).structuredContent as {
      orders: Array<{ order_id: string }>;
      totalMatching: number;
    };
    expect(page.totalMatching).toBe(176);
  });

  it("keeps the price the order paid when the list price changes later", async () => {
    const order = (await create({ customer: "orders@gulshanmart.pk", lines: [{ product: "Sunflower Oil 5L", quantity: 1 }] }))
      .structuredContent as Created;
    await asOwner((db) =>
      db.query("UPDATE products SET list_price = 9999 WHERE org_id = $1 AND name = 'Sunflower Oil 5L'", [company]),
    );
    const paid = await asOwner(
      async (db) =>
        (
          await db.query<{ unit_price: string }>(
            "SELECT unit_price::text FROM order_items WHERE org_id = $1 AND order_id = $2",
            [company, order.order_id],
          )
        ).rows[0]?.unit_price,
    );
    expect(paid).toBe("3150.00");
    await asOwner((db) =>
      db.query("UPDATE products SET list_price = 3150 WHERE org_id = $1 AND name = 'Sunflower Oil 5L'", [company]),
    );
  });

  it("writes nothing at all if anything fails after the order row is inserted", async () => {
    const before = await orderCount();
    const attempt = forTenant(
      { orgId: company },
      async (db) => {
        await createOrder(db, company, { customer: "Gulshan Mart", orderDate: null, lines: [{ product: "Sunflower Oil 5L", quantity: 1 }] });
        throw new Error("something failed after the inserts");
      },
      { write: true },
    );
    await expect(attempt).rejects.toThrow("something failed after the inserts");
    expect(await orderCount()).toBe(before);
  });

  it("gives two orders created at the same moment different numbers", async () => {
    const results = await Promise.all(
      [1, 2, 3].map(() => create({ customer: "Gulshan Mart", lines: [{ product: "Sunflower Oil 5L", quantity: 1 }] })),
    );
    const ids = results.map((r) => (r.structuredContent as Created).order_id);
    expect(new Set(ids).size).toBe(3);
  });

  it.each([
    ["an unknown customer", { customer: "Nobody Traders", lines: [{ product: "Sunflower Oil 5L", quantity: 1 }] }, "No customer is called"],
    ["an unknown product", { customer: "Gulshan Mart", lines: [{ product: "Sunflower Oil 5L", quantity: 1 }, { product: "Gold Bars", quantity: 1 }] }, "No product is called 'Gold Bars'"],
    ["a product given twice", { customer: "Gulshan Mart", lines: [{ product: "Sunflower Oil 5L", quantity: 1 }, { product: "sunflower oil 5l", quantity: 2 }] }, "more than once"],
    ["a date in the future", { customer: "Gulshan Mart", order_date: "2099-01-01", lines: [{ product: "Sunflower Oil 5L", quantity: 1 }] }, "in the future"],
  ])("refuses %s with a message that says how to fix it, and saves nothing", async (_, args, message) => {
    const before = await orderCount();
    const result = await create(args);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain(message);
    expect(text(result)).toContain("Nothing was saved");
    expect(await orderCount()).toBe(before);
  });

  it.each([
    ["no lines", { customer: "Gulshan Mart", lines: [] }],
    ["a quantity of 0", { customer: "Gulshan Mart", lines: [{ product: "Sunflower Oil 5L", quantity: 0 }] }],
    ["a fractional quantity", { customer: "Gulshan Mart", lines: [{ product: "Sunflower Oil 5L", quantity: 1.5 }] }],
    ["more than 50 products", { customer: "Gulshan Mart", lines: Array.from({ length: 51 }, (_, i) => ({ product: `P${i}`, quantity: 1 })) }],
  ])("refuses %s before reaching the database", async (_, args) => {
    const before = await orderCount();
    const refused = await create(args)
      .then((result) => result.isError === true)
      .catch(() => true); // the SDK may report invalid input as a protocol error instead
    expect(refused).toBe(true);
    expect(await orderCount()).toBe(before);
  });

  it("never takes a price from the model: a price it sends is ignored or refused", async () => {
    const result = await create({ customer: "Gulshan Mart", lines: [{ product: "Sunflower Oil 5L", quantity: 1, unit_price: 1 }] }).catch(
      () => ({ isError: true }) as ToolResult,
    );
    if (!result.isError) {
      expect((result.structuredContent as Created).lines[0]?.unit_price).toBe(3150);
    }
  });

  it("can't create an order for another company's customer", async () => {
    // other-company has no customers; Gulshan Mart belongs to other companies only.
    const result = await create({ customer: "Gulshan Mart", lines: [{ product: "Sunflower Oil 5L", quantity: 1 }] }, other);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("No customer is called");
  });
});
