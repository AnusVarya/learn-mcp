import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Identity } from "../src/auth/identity";
import { connect } from "./helpers";

// list_orders and get_sales_summary, called through a real MCP client against
// the test run's database. The demo company has the sample data (175 orders,
// 3,960,040.00 PKR, 18 products, 11 customers); another company has none.

const demo: Identity = { userId: "user-demo", orgId: "demo-company", role: "member", clientId: "test-client" };
const otherCompany: Identity = { userId: "user-other", orgId: "other-company", role: "admin", clientId: "test-client" };

type ToolResult = { isError?: boolean; content?: unknown; structuredContent?: unknown };
type Order = { order_id: string; order_date: string; customer: string; city: string; lines: number; units: number; total: number };
type Page = { orders: Order[]; totalMatching: number | null; nextCursor: string | null };
type Group = { group: string; detail: string | null; orders: number; units: number; revenue: number; share_percent: number };
type Summary = {
  groups: Group[];
  rest: { groups: number; units: number; revenue: number; share_percent: number } | null;
  total: { groups: number; orders: number; units: number; revenue: number };
};

const cents = (n: number) => Math.round(n * 100);
const text = (result: ToolResult) =>
  (result.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("\n");

let asDemo: Client;
let asOther: Client;
beforeAll(async () => {
  asDemo = await connect(demo);
  asOther = await connect(otherCompany);
});
afterAll(async () => {
  await asDemo.close();
  await asOther.close();
});

const call = async (client: Client, name: string, args: Record<string, unknown>) =>
  (await client.callTool({ name, arguments: args })) as ToolResult;
const list = async (args: Record<string, unknown> = {}, client = asDemo) =>
  (await call(client, "list_orders", args)).structuredContent as Page;
const summarize = async (args: Record<string, unknown>, client = asDemo) =>
  (await call(client, "get_sales_summary", args)).structuredContent as Summary;

/** Every order the filters match, following nextCursor page by page. */
async function allPages(args: Record<string, unknown>): Promise<{ orders: Order[]; pages: number }> {
  const orders: Order[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = await list({ ...args, ...(cursor ? { cursor } : {}) });
    orders.push(...page.orders);
    cursor = page.nextCursor ?? undefined;
    pages++;
    if (pages > 50) throw new Error("Paging never ended");
  } while (cursor);
  return { orders, pages };
}

describe("list_orders", () => {
  it("is read-only, and pages 20 at a time by default, newest first", async () => {
    const { tools } = await asDemo.listTools();
    const tool = tools.find((t) => t.name === "list_orders");
    expect(tool?.annotations?.readOnlyHint).toBe(true);

    const page = await list();
    expect(page.orders).toHaveLength(20);
    expect(page.totalMatching).toBe(175);
    expect(page.nextCursor).toEqual(expect.any(String));
    const keys = page.orders.map((o) => `${o.order_date} ${o.order_id}`);
    expect(keys).toEqual([...keys].sort().reverse());
  });

  it("reaches every order exactly once by following the cursor", async () => {
    const { orders, pages } = await allPages({ limit: 50 });
    expect(pages).toBe(4); // 50 + 50 + 50 + 25
    expect(new Set(orders.map((o) => o.order_id)).size).toBe(175);
    expect(orders).toHaveLength(175);
    // Every line of every order, added up, is the company's whole revenue.
    expect(orders.reduce((sum, o) => sum + cents(o.total), 0)).toBe(cents(3960040));
  });

  it("gives the total only on the first page", async () => {
    const first = await list({ limit: 5 });
    const second = await list({ limit: 5, cursor: first.nextCursor });
    expect(first.totalMatching).toBe(175);
    expect(second.totalMatching).toBeNull();
    expect(second.orders[0]?.order_id).not.toBe(first.orders[0]?.order_id);
  });

  it("filters by customer name or exact email", async () => {
    const byName = await allPages({ customer: "gulshan", limit: 50 });
    expect(byName.orders).toHaveLength(24);
    expect(new Set(byName.orders.map((o) => o.customer))).toEqual(new Set(["Gulshan Mart"]));
    const byEmail = await list({ customer: "Orders@GulshanMart.pk", limit: 50 });
    expect(byEmail.totalMatching).toBe(24);
  });

  it("filters by product, keeping each order's full total", async () => {
    // Sunflower Oil 5L is on 21 order lines (14 at the old price, 7 at the
    // new), at most one line per order, so 21 orders.
    const oil = await allPages({ product: "sunflower oil 5l", limit: 50 });
    expect(oil.orders).toHaveLength(21);
    expect(oil.orders.some((o) => o.lines > 1)).toBe(true); // the other lines still count
  });

  it("filters by date range", async () => {
    const { orders } = await allPages({ from: "2026-07-01", to: "2026-09-30", limit: 50 });
    expect(orders.length).toBeGreaterThan(0);
    for (const o of orders) {
      expect(o.order_date >= "2026-07-01" && o.order_date <= "2026-09-30").toBe(true);
    }
  });

  it("treats % and _ in a name as plain characters, not wildcards", async () => {
    expect((await list({ customer: "%" })).totalMatching).toBe(0);
    expect((await list({ product: "_" })).totalMatching).toBe(0);
  });

  it("refuses a cursor used with different filters, or a made-up one, with a way to recover", async () => {
    const first = await list({ customer: "gulshan", limit: 5 });
    const switched = await call(asDemo, "list_orders", { customer: "quetta", cursor: first.nextCursor });
    expect(switched.isError).toBe(true);
    expect(text(switched)).toContain("different filters");

    const made = await call(asDemo, "list_orders", { cursor: "not-a-real-cursor" });
    expect(made.isError).toBe(true);
    expect(text(made)).toContain("leave the cursor out");
  });

  it("refuses a date range that ends before it starts", async () => {
    const result = await call(asDemo, "list_orders", { from: "2026-09-01", to: "2026-08-01" });
    expect(result.isError).toBe(true);
  });

  it("shows another company none of the demo company's orders, even with its cursor", async () => {
    expect(await list({}, asOther)).toEqual({ orders: [], totalMatching: 0, nextCursor: null });
    // A cursor carries a position, never a company: used by another company,
    // it pages through that company's own (empty) orders.
    const demoCursor = (await list({ limit: 5 })).nextCursor;
    const page = await list({ limit: 5, cursor: demoCursor }, asOther);
    expect(page.orders).toEqual([]);
  });
});

describe("get_sales_summary", () => {
  it("is read-only", async () => {
    const { tools } = await asDemo.listTools();
    expect(tools.find((t) => t.name === "get_sales_summary")?.annotations?.readOnlyHint).toBe(true);
  });

  it("totals by month: the most recent months, oldest first, adding up to the whole", async () => {
    const s = await summarize({ group_by: "month" });
    expect(s.total.orders).toBe(175);
    expect(s.total.revenue).toBe(3960040);
    expect(s.groups).toHaveLength(Math.min(12, s.total.groups));
    const months = s.groups.map((g) => g.group);
    expect(months).toEqual([...months].sort());
    const shown = s.groups.reduce((sum, g) => sum + cents(g.revenue), 0);
    expect(shown + cents(s.rest?.revenue ?? 0)).toBe(cents(s.total.revenue));
  });

  it("totals by product: the top 5, the other 13 added up, and the same figures as answer_business_question", async () => {
    const s = await summarize({ group_by: "product", limit: 5 });
    expect(s.groups).toHaveLength(5);
    expect(s.total.groups).toBe(18);
    expect(s.rest?.groups).toBe(13);
    expect(s.total.units).toBe(s.groups.reduce((n, g) => n + g.units, 0) + (s.rest?.units ?? 0));

    // Both tools build on the same order lines, so they must agree.
    const answer = (await call(asDemo, "answer_business_question", { question: "top_products", limit: 5 }))
      .structuredContent as { rows: Array<{ product: string; revenue: number }> };
    expect(s.groups.map((g) => [g.group, g.revenue])).toEqual(answer.rows.map((r) => [r.product, r.revenue]));
  });

  it("totals by customer, with each customer's city and a share that adds up to 100%", async () => {
    const s = await summarize({ group_by: "customer", limit: 50 });
    expect(s.total.groups).toBe(11);
    expect(s.rest).toBeNull();
    expect(s.groups.find((g) => g.group === "Gulshan Mart")).toMatchObject({ detail: "Hyderabad", orders: 24 });
    const share = s.groups.reduce((sum, g) => sum + g.share_percent, 0);
    expect(share).toBeGreaterThan(99.5);
    expect(share).toBeLessThan(100.5);
  });

  it("shows another company nothing", async () => {
    const s = await summarize({ group_by: "product" }, asOther);
    expect(s).toEqual({
      group_by: "product",
      from: null,
      to: null,
      groups: [],
      rest: null,
      total: { groups: 0, orders: 0, units: 0, revenue: 0 },
    });
  });
});
