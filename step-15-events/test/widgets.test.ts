import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyDemoCompany } from "../scripts/seed-demo";
import { WIDGET_HTML } from "../src/widgets/generated/html";
import { connect, tenant } from "./helpers";
import { asOwnerFor } from "./pg";

// npm test runs npm run build:widgets first, so these check the pages that
// would be deployed, served through a real MCP client.

const MCP_APP_MIME = "text/html;profile=mcp-app";
// Roughly what claude.ai and Claude Desktop keep of one tool result before
// swapping it for a file pointer (build-mcp-app, payload-budgeting.md).
const RESULT_BUDGET = 130_000;

const demo = tenant("user-demo", "demo-company", "member");
const otherCompany = tenant("user-other", "other-company", "admin");
// The order form's test places an order, so it uses a company of its own (a
// copy of the demo company), never the demo company that other files count.
const formCompany = `form-test-${crypto.randomUUID().slice(0, 8)}`;
const formShop = tenant("user-form", formCompany, "member");

let asDemo: Client;
let asOther: Client;
let asFormShop: Client;
beforeAll(async () => {
  await asOwnerFor(formCompany, (db) => copyDemoCompany(db, formCompany));
  asDemo = await connect(demo);
  asOther = await connect(otherCompany);
  asFormShop = await connect(formShop);
});
afterAll(async () => {
  await asDemo.close();
  await asOther.close();
  await asFormShop.close();
});

const uriOf = async (client: Client, toolName: string) => {
  const { tools } = await client.listTools();
  return (tools.find((t) => t.name === toolName)?._meta as ToolMeta | undefined)?.ui?.resourceUri;
};

type ToolMeta = { ui?: { resourceUri?: string } };

describe("widget pages", () => {
  it("are each one self-contained HTML page, loading nothing from elsewhere", () => {
    // The host's iframe sandbox blocks anything fetched from another origin,
    // so a page that needs one renders blank.
    for (const [name, html] of Object.entries<string>(WIDGET_HTML)) {
      expect(html.startsWith("<!doctype html>"), name).toBe(true);
      expect(html, name).toContain('<div id="root"></div>');
      expect(html, name).not.toMatch(/<script\b[^>]*\ssrc\s*=/i);
      expect(html, name).not.toMatch(/<link\b/i);
    }
  });

  it("are served as MCP Apps resources, one per widget", async () => {
    const { resources } = await asDemo.listResources();
    const widgets = resources.filter((r) => r.uri.startsWith("ui://"));
    expect(widgets.map((r) => r.uri).sort()).toEqual(
      Object.keys(WIDGET_HTML).map((name) => `ui://stockroom/${name}.html`).sort(),
    );
    for (const resource of widgets) {
      const { contents } = await asDemo.readResource({ uri: resource.uri });
      expect(contents).toHaveLength(1);
      expect(contents[0]?.mimeType).toBe(MCP_APP_MIME);
      expect((contents[0] as { text?: string }).text).toMatch(/^<!doctype html>/);
    }
  });
});

describe("OrdersTable and list_orders", () => {
  it("links list_orders to the orders table, which the server serves", async () => {
    const uri = await uriOf(asDemo, "list_orders");
    expect(uri).toBe("ui://stockroom/orders-table.html");
    const { contents } = await asDemo.readResource({ uri: uri! });
    expect(contents[0]?.mimeType).toBe(MCP_APP_MIME);
  });

  it("keeps the most a page can hold well under a host's result budget, text and data together", async () => {
    const result = await asDemo.callTool({ name: "list_orders", arguments: { limit: 50 } });
    expect(result.isError).toBeFalsy();
    const page = result.structuredContent as { orders: unknown[]; nextCursor: string | null };
    expect(page.orders.length).toBeGreaterThan(0);
    expect(JSON.stringify(result).length).toBeLessThan(RESULT_BUDGET / 4);
  });

  it("gives the widget the next page through the same tool and cursor it would call back with", async () => {
    // What the Load more button sends: the model's filters plus nextCursor.
    const filters = { from: "2026-01-01", limit: 5 };
    const first = (await asDemo.callTool({ name: "list_orders", arguments: filters })).structuredContent as {
      orders: Array<{ order_id: string }>;
      nextCursor: string | null;
    };
    expect(first.nextCursor).not.toBeNull();
    const next = (await asDemo.callTool({ name: "list_orders", arguments: { ...filters, cursor: first.nextCursor } }))
      .structuredContent as { orders: Array<{ order_id: string }> };
    const firstIds = new Set(first.orders.map((o) => o.order_id));
    expect(next.orders.length).toBeGreaterThan(0);
    expect(next.orders.some((o) => firstIds.has(o.order_id))).toBe(false);
  });
});

describe("SalesChart and get_sales_summary", () => {
  it("links get_sales_summary to the sales chart, which the server serves", async () => {
    const uri = await uriOf(asDemo, "get_sales_summary");
    expect(uri).toBe("ui://stockroom/sales-chart.html");
    const { contents } = await asDemo.readResource({ uri: uri! });
    expect(contents[0]?.mimeType).toBe(MCP_APP_MIME);
  });

  it("answers each of the chart's three buttons, with figures that add up to the same total", async () => {
    // What the Month / Product / Customer buttons send: the same dates, a new group_by.
    const totals: number[] = [];
    for (const group_by of ["month", "product", "customer"]) {
      const result = await asDemo.callTool({ name: "get_sales_summary", arguments: { group_by, from: "2026-01-01" } });
      expect(result.isError, group_by).toBeFalsy();
      const summary = result.structuredContent as { total: { revenue: number }; groups: unknown[] };
      expect(summary.groups.length, group_by).toBeGreaterThan(0);
      expect(JSON.stringify(result).length, group_by).toBeLessThan(RESULT_BUDGET / 4);
      totals.push(summary.total.revenue);
    }
    expect(new Set(totals).size).toBe(1);
  });
});

type FormOptions = {
  customers: Array<{ name: string; email: string; city: string }>;
  products: Array<{ name: string; list_price: number }>;
  prefill: { customer: string | null; lines: Array<{ product: string; quantity: number }> };
};

describe("OrderForm, open_order_form and create_order", () => {
  it("opens the order form from a read-only tool that takes no company", async () => {
    const { tools } = await asDemo.listTools();
    const tool = tools.find((t) => t.name === "open_order_form");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect((tool?._meta as ToolMeta | undefined)?.ui?.resourceUri).toBe("ui://stockroom/order-form.html");
    expect(Object.keys((tool?.inputSchema as { properties?: object }).properties ?? {}).sort()).toEqual(["customer", "lines"]);
  });

  it("offers only the caller's own company's customers and products", async () => {
    const mine = (await asDemo.callTool({ name: "open_order_form", arguments: {} })).structuredContent as FormOptions;
    expect(mine.customers.length).toBeGreaterThan(0);
    expect(mine.products.length).toBeGreaterThan(0);
    // other-company has no sales data: it must get empty lists, never the demo company's.
    const theirs = await asOther.callTool({ name: "open_order_form", arguments: { customer: mine.customers[0]!.email } });
    const lists = theirs.structuredContent as FormOptions;
    expect(lists.customers).toEqual([]);
    expect(lists.products).toEqual([]);
    expect(JSON.stringify(theirs)).not.toContain(mine.products[0]!.name);
  });

  it("hands the model's prefill to the form, and stays well under a host's result budget", async () => {
    const result = await asDemo.callTool({
      name: "open_order_form",
      arguments: { customer: "Gulshan Mart", lines: [{ product: "Basmati Rice 5kg", quantity: 10 }] },
    });
    const form = result.structuredContent as FormOptions;
    expect(form.prefill).toEqual({ customer: "Gulshan Mart", lines: [{ product: "Basmati Rice 5kg", quantity: 10 }] });
    expect(JSON.stringify(result).length).toBeLessThan(RESULT_BUDGET / 2);
  });

  it("places an order with exactly what the form's Place order button sends", async () => {
    const form = (await asFormShop.callTool({ name: "open_order_form", arguments: {} })).structuredContent as FormOptions;
    const customer = form.customers[0]!;
    const [first, second] = form.products;
    // The button sends the customer's email (names aren't unique) and exact product names.
    const placed = await asFormShop.callTool({
      name: "create_order",
      arguments: { customer: customer.email, lines: [{ product: first!.name, quantity: 2 }, { product: second!.name, quantity: 1 }] },
    });
    expect(placed.isError).toBeFalsy();
    const order = placed.structuredContent as { order_id: string; customer_email: string; total: number };
    expect(order.customer_email).toBe(customer.email);
    expect(order.total).toBeCloseTo(first!.list_price * 2 + second!.list_price, 2);
    // It's now this company's newest order (dated today, after all the copied ones).
    const page = (await asFormShop.callTool({ name: "list_orders", arguments: { limit: 1 } })).structuredContent as {
      orders: Array<{ order_id: string; total: number }>;
    };
    expect(page.orders[0]).toMatchObject({ order_id: order.order_id, total: order.total });
  });
});

describe("TaskStatus and the report tools", () => {
  it("is shown by every tool that starts a report or says how far it has got", async () => {
    for (const tool of ["generate_sales_report", "start_sales_report", "get_report_status"]) {
      expect(await uriOf(asDemo, tool), tool).toBe("ui://stockroom/task-status.html");
    }
    // Pressing its buttons calls this one; it must not open a second card.
    expect(await uriOf(asDemo, "confirm_sales_report")).toBeUndefined();
    const { contents } = await asDemo.readResource({ uri: "ui://stockroom/task-status.html" });
    expect(contents[0]?.mimeType).toBe(MCP_APP_MIME);
  });
});

describe("choosing a widget", () => {
  // The model chooses a widget from the tool descriptions alone. Each widget
  // tool must say what it shows and point to the tool for the other two
  // intents, so a later edit can't quietly drop the routing.
  it("tells the model which tool shows the table, the chart and the form", async () => {
    const { tools } = await asDemo.listTools();
    const description = (name: string) => tools.find((t) => t.name === name)?.description ?? "";
    expect(description("list_orders")).toMatch(/table/);
    expect(description("list_orders")).toContain("get_sales_summary");
    expect(description("list_orders")).toContain("open_order_form");
    expect(description("get_sales_summary")).toMatch(/chart/);
    expect(description("get_sales_summary")).toContain("list_orders");
    expect(description("open_order_form")).toMatch(/form/);
    expect(description("open_order_form")).toContain("create_order");
    // The tools that answer the same requests without a widget send the model to the one with it.
    expect(description("create_order")).toContain("open_order_form");
    expect(description("answer_business_question")).toContain("get_sales_summary");
  });
});
