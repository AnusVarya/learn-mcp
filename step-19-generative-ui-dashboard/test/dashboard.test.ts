import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forecast } from "../src/sales/forecast";
import { previousRange, resolvePeriod } from "../src/sales/periods";
import { connect, tenant } from "./helpers";

// Step 19: show_dashboard, and the ten intents of DASHBOARD.md as the tool
// calls a model would make. What a model really chooses is for the evals.

const demo = tenant("user-demo", "demo-company", "member");
const nobody = tenant("user-nobody", `no-orders-${crypto.randomUUID().slice(0, 8)}`, "member");

let asDemo: Client;
let asNobody: Client;
beforeAll(async () => {
  asDemo = await connect(demo);
  asNobody = await connect(nobody);
});
afterAll(async () => {
  await asDemo.close();
  await asNobody.close();
});

type Panel = {
  type: string;
  title: string;
  state: string;
  message?: string;
  kpi?: { value: number; previous: number };
  chart?: { points: Array<{ label: string; value: number; estimate?: boolean }> };
  table?: { rows: unknown[][] };
};
type Dashboard = { period: { from: string; to: string }; panels: Panel[] };

async function show(client: Client, args: Record<string, unknown>) {
  const result = await client.callTool({ name: "show_dashboard", arguments: args });
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return { ...(result.structuredContent as Dashboard), text: (result.content as Array<{ text: string }>)[0]!.text, size: JSON.stringify(result).length };
}

const year = { from: "2026-01-01", to: "2026-11-30" };

describe("periods", () => {
  const today = new Date("2026-12-23T09:00:00Z");

  it("turns each name into dates, following the fiscal year", () => {
    expect(resolvePeriod("this_month", today, 1)).toEqual({ from: "2026-12-01", to: "2026-12-23" });
    expect(resolvePeriod("last_month", today, 1)).toEqual({ from: "2026-11-01", to: "2026-11-30" });
    expect(resolvePeriod("this_quarter", today, 1)).toEqual({ from: "2026-10-01", to: "2026-12-23" });
    expect(resolvePeriod("last_quarter", today, 1)).toEqual({ from: "2026-07-01", to: "2026-09-30" });
    // A fiscal year from July: December is in the second quarter, October to December.
    expect(resolvePeriod("this_year", today, 7)).toEqual({ from: "2026-07-01", to: "2026-12-23" });
    expect(resolvePeriod("last_quarter", today, 2)).toEqual({ from: "2026-08-01", to: "2026-10-31" });
    expect(resolvePeriod("last_quarter", new Date("2027-01-05T00:00:00Z"), 1)).toEqual({ from: "2026-10-01", to: "2026-12-31" });
    expect(resolvePeriod("last_12_months", today, 1)).toEqual({ from: "2026-01-01", to: "2026-12-23" });
  });

  it("compares whole months with whole months, and other ranges with as many days", () => {
    expect(previousRange({ from: "2026-07-01", to: "2026-09-30" })).toEqual({ from: "2026-04-01", to: "2026-06-30" });
    expect(previousRange({ from: "2026-03-01", to: "2026-03-31" })).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(previousRange({ from: "2026-12-01", to: "2026-12-23" })).toEqual({ from: "2026-11-08", to: "2026-11-30" });
  });
});

describe("forecast", () => {
  it("carries the straight line on, and never goes below zero", () => {
    const history = [1, 2, 3].map((n) => ({ month: `2026-0${n}`, revenue: n * 100 }));
    expect(forecast(history, 2)).toEqual([
      { month: "2026-04", revenue: 400 },
      { month: "2026-05", revenue: 500 },
    ]);
    const falling = [300, 200, 100].map((revenue, i) => ({ month: `2026-0${i + 1}`, revenue }));
    expect(forecast(falling, 3).map((f) => f.revenue)).toEqual([0, 0, 0]);
  });
});

describe("the ten intents, as tool calls", () => {
  const intents: Array<[string, Array<Record<string, unknown>>]> = [
    ["how did we do", [{ type: "kpi", metric: "revenue" }, { type: "kpi", metric: "orders" }, { type: "kpi", metric: "average_order_value" }, { type: "chart", group_by: "month" }, { type: "chart", group_by: "product" }]],
    ["monthly review", [{ type: "kpi", metric: "revenue" }, { type: "kpi", metric: "orders" }, { type: "chart", group_by: "category" }, { type: "chart", group_by: "customer" }, { type: "chart", group_by: "product" }, { type: "table", rows: "large_orders" }]],
    ["forecast", [{ type: "forecast" }, { type: "chart", group_by: "month" }]],
    ["selling and not", [{ type: "chart", group_by: "product" }, { type: "table", rows: "slow_products" }]],
    ["best customers", [{ type: "chart", group_by: "customer" }, { type: "chart", group_by: "city" }, { type: "table", rows: "repeat_customers" }]],
    ["import and draft", [{ type: "imports" }, { type: "draft" }]],
  ];

  it.each(intents)("fills the panels for '%s', in the order asked", async (_name, panels) => {
    const dashboard = await show(asDemo, { ...year, panels });
    expect(dashboard.panels.map((p) => p.type)).toEqual(panels.map((p) => p.type));
    expect(dashboard.panels.filter((p) => p.state === "error")).toEqual([]);
    expect(dashboard.size).toBeLessThan(30_000);
  });

  it("uses the widget of the single-purpose tool for the other four", async () => {
    const { tools } = await asDemo.listTools();
    const widget = (name: string) => (tools.find((t) => t.name === name)?._meta as { ui?: { resourceUri?: string } } | undefined)?.ui?.resourceUri;
    expect(["show_dashboard", "get_sales_summary", "list_orders", "open_order_form", "generate_sales_report"].map(widget)).toEqual(
      ["dashboard", "sales-chart", "orders-table", "order-form", "task-status"].map((name) => `ui://stockroom/${name}.html`),
    );
  });

  it("agrees with get_sales_summary about the same dates", async () => {
    const dashboard = await show(asDemo, { ...year, panels: [{ type: "kpi", metric: "revenue" }, { type: "chart", group_by: "city", limit: 24 }] });
    const summary = await asDemo.callTool({ name: "get_sales_summary", arguments: { group_by: "month", ...year } });
    const total = (summary.structuredContent as { total: { revenue: number } }).total.revenue;
    expect(dashboard.panels[0]!.kpi!.value).toBe(total);
    const cities = dashboard.panels[1]!.chart!.points.reduce((sum, p) => sum + p.value, 0);
    expect(cities).toBeCloseTo(total, 1);
    expect(dashboard.text).toContain(`${total} PKR`);
    expect(dashboard.text).toContain("<untrusted-data");
  });
});

describe("another company, and requests it refuses", () => {
  it("shows a company without orders empty panels, never the demo company's", async () => {
    const panels = [{ type: "kpi", metric: "revenue" }, { type: "chart", group_by: "customer" }, { type: "table", rows: "repeat_customers" }, { type: "forecast" }, { type: "imports" }];
    const dashboard = await show(asNobody, { ...year, panels });
    expect(dashboard.panels.map((p) => p.state)).toEqual(["empty", "empty", "empty", "empty", "empty"]);
    expect(dashboard.panels.every((p) => p.message)).toBe(true);
  });

  it.each([
    ["no panels", { panels: [] }],
    ["seven panels", { panels: Array(7).fill({ type: "draft" }) }],
    ["an unknown panel", { panels: [{ type: "pie" }] }],
    ["a company ID", { panels: [{ type: "draft" }], org_id: "demo-company" }],
    ["only one date", { from: "2026-01-01", panels: [{ type: "draft" }] }],
    ["a period and dates", { period: "this_month", ...year, panels: [{ type: "draft" }] }],
    ["dates the wrong way round", { from: "2026-02-01", to: "2026-01-01", panels: [{ type: "draft" }] }],
  ])("refuses %s", async (_name, args) => {
    const result = await asNobody.callTool({ name: "show_dashboard", arguments: args });
    expect(result.isError).toBe(true);
  });
});
