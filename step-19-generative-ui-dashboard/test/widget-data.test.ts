import { describe, expect, it } from "vitest";
import { asCreated, asOptions, type Options, startingForm, validQuantity } from "../widgets/order-form/data";
import { asPage, filtersOf, formatDate } from "../widgets/orders-table/data";
import { asDashboard, barsOf, kpiOf } from "../widgets/dashboard/data";
import { asSummary, bars, describeRange, type Summary } from "../widgets/sales-chart/data";
import { formatCount, formatMonth, formatPkr, formatPkrCompact } from "../widgets/shared/format";
import { asReport } from "../widgets/task-status/data";

// Step 17: unit tests for what the widgets do with a tool's result: checking
// its shape, formatting figures and preparing what's drawn. These are plain
// functions (each widget's data.ts), so they run in milliseconds with no
// database and no browser. widgets.test.ts checks the other side: that the
// tools send the widgets the right data. How the widgets look in Claude and
// ChatGPT is left to the manual pass.

// Intl puts a non-breaking space between "Rs" and the figure (so the two never
// wrap apart). Compare with ordinary spaces so the expected values read plainly.
const plain = (text: string) => text.replace(/\u00a0/g, " ");

describe("formatting (widgets/shared/format.ts)", () => {
  it("shows rupees without paisa, and counts with thousands separators", () => {
    expect(plain(formatPkr(12_345.6))).toBe("Rs 12,346");
    expect(plain(formatPkr(0))).toBe("Rs 0");
    expect(formatCount(1_234_567)).toBe("1,234,567");
  });

  it("shortens chart labels", () => {
    expect(plain(formatPkrCompact(950_000))).toBe("Rs 950K");
    expect(plain(formatPkrCompact(1_234_567))).toBe("Rs 1.2M");
  });

  it("reads months and days as UTC, and leaves a value it can't read as it is", () => {
    expect(formatMonth("2026-03")).toBe("Mar 2026");
    expect(formatMonth("2026-01")).toBe("Jan 2026"); // a time zone behind UTC would make this Dec 2025
    expect(formatMonth("not-a-month")).toBe("not-a-month");
    expect(formatDate("2026-03-05")).toBe("5 Mar 2026");
    expect(formatDate("soon")).toBe("soon");
  });
});

describe("orders table (widgets/orders-table/data.ts)", () => {
  it("accepts list_orders' result, filling in what's missing", () => {
    expect(asPage({ orders: [] })).toEqual({ orders: [], totalMatching: null, nextCursor: null });
    expect(asPage({ orders: [], totalMatching: 3, nextCursor: "abc" })).toEqual({ orders: [], totalMatching: 3, nextCursor: "abc" });
  });

  it("refuses anything that isn't a page of orders, so the widget shows a message instead of a broken table", () => {
    for (const value of [null, undefined, "orders", 42, {}, { orders: "none" }]) expect(asPage(value), String(value)).toBeNull();
  });

  it("repeats only list_orders' own filters for the next page, never anything else the call had", () => {
    expect(filtersOf({ from: "2026-01-01", customer: "Ali", limit: 20, cursor: "old", org_id: "someone-else" })).toEqual({
      from: "2026-01-01",
      customer: "Ali",
      limit: 20,
    });
  });
});

const summary = (over: Partial<Summary>): Summary => ({
  group_by: "product",
  from: null,
  to: null,
  groups: [],
  rest: null,
  total: { groups: 0, orders: 0, units: 0, revenue: 0 },
  ...over,
});
const group = (name: string, revenue: number) => ({ group: name, detail: null, orders: 1, units: 1, revenue, share_percent: 10 });

describe("sales chart (widgets/sales-chart/data.ts)", () => {
  it("draws months oldest first, whatever order they came in", () => {
    const drawn = bars(summary({ group_by: "month", groups: [group("2026-03", 3), group("2026-01", 1), group("2026-02", 2)] }));
    expect(drawn.map((bar) => bar.label)).toEqual(["Jan 2026", "Feb 2026", "Mar 2026"]);
  });

  it("keeps products in the server's order, and adds the rest as one grey bar so the bars add up to the total", () => {
    const drawn = bars(
      summary({
        groups: [group("Saffron 1g", 700), group("Cardamom 50g", 200)],
        rest: { groups: 3, units: 9, revenue: 100, share_percent: 10 },
        total: { groups: 5, orders: 9, units: 20, revenue: 1_000 },
      }),
    );
    expect(drawn.map((bar) => bar.label)).toEqual(["Saffron 1g", "Cardamom 50g", "3 other products"]);
    expect(drawn.at(-1)?.muted).toBe(true);
    expect(drawn.reduce((sum, bar) => sum + bar.value, 0)).toBe(1_000);
  });

  it("never adds an 'other' bar to months", () => {
    const drawn = bars(summary({ group_by: "month", groups: [group("2026-01", 1)], rest: { groups: 2, units: 1, revenue: 5, share_percent: 1 } }));
    expect(drawn).toHaveLength(1);
  });

  it("says which dates the chart covers", () => {
    expect(describeRange(summary({ from: "2026-01-01", to: "2026-03-31" }))).toBe("2026-01-01 to 2026-03-31");
    expect(describeRange(summary({ from: "2026-01-01" }))).toBe("from 2026-01-01");
    expect(describeRange(summary({ to: "2026-03-31" }))).toBe("up to 2026-03-31");
    expect(describeRange(summary({}))).toBe("all dates");
  });

  it("refuses a result with an unknown grouping or no total", () => {
    expect(asSummary(summary({}))).not.toBeNull();
    expect(asSummary({ ...summary({}), group_by: "city" })).toBeNull();
    expect(asSummary({ ...summary({}), total: null })).toBeNull();
    expect(asSummary(null)).toBeNull();
  });
});

const options = (over: Partial<Options> = {}): Options => ({
  customers: [
    { name: "Ali Traders", email: "ali@shop.pk", city: "Lahore" },
    { name: "Noor Mart", email: "noor-1@shop.pk", city: "Karachi" },
    { name: "Noor Mart", email: "noor-2@shop.pk", city: "Quetta" },
  ],
  products: [
    { name: "Saffron 1g", category: "Spices", list_price: 900 },
    { name: "Cardamom 50g", category: "Spices", list_price: 450 },
  ],
  more_customers: false,
  more_products: false,
  prefill: { customer: null, lines: [] },
  ...over,
});

describe("order form (widgets/order-form/data.ts)", () => {
  it("fills in the model's customer and products when they match, in any case", () => {
    const form = startingForm(options({ prefill: { customer: "ali traders", lines: [{ product: "saffron 1G", quantity: 3 }] } }));
    expect(form).toEqual({ customer: "ali@shop.pk", lines: [{ product: "Saffron 1g", quantity: "3" }] });
  });

  it("leaves the customer for the person to choose when two share a name", () => {
    expect(startingForm(options({ prefill: { customer: "Noor Mart", lines: [] } })).customer).toBe("");
  });

  it("drops a product the company doesn't sell, and starts with one empty line if nothing is left", () => {
    const form = startingForm(options({ prefill: { customer: null, lines: [{ product: "Gold bar", quantity: 1 }] } }));
    expect(form.lines).toEqual([{ product: "", quantity: "1" }]);
  });

  it("accepts whole quantities from 1 to 10,000 only, the same limits create_order has", () => {
    const ok = (quantity: string) => validQuantity({ product: "Saffron 1g", quantity });
    expect(["1", "10000"].map(ok)).toEqual([true, true]);
    expect(["0", "-1", "1.5", "10001", "", "abc"].map(ok)).toEqual([false, false, false, false, false, false]);
  });

  it("checks the shapes of open_order_form's and create_order's results", () => {
    expect(asOptions({ customers: [], products: [] })).toEqual({
      customers: [],
      products: [],
      more_customers: false,
      more_products: false,
      prefill: { customer: null, lines: [] },
    });
    expect(asOptions({ customers: [] })).toBeNull();
    expect(asCreated({ order_id: "SO-1", lines: [], total: 10 })).not.toBeNull();
    expect(asCreated({ order_id: "SO-1", lines: [] })).toBeNull();
  });
});

describe("report card (widgets/task-status/data.ts)", () => {
  const period = { run_id: "run-1", period_from: "2026-01-01", period_to: "2026-03-31" };
  const reportSummary = { total: { orders: 2, units: 3, revenue: 4 }, by_month: [], top_products: [], top_customers: [] };

  it("reads start_sales_report's answer as a report that has just been queued", () => {
    expect(asReport(period)).toMatchObject({ run_id: "run-1", status: "queued", finished: false, summary: null, checked: true });
  });

  it("reads get_report_status's answer as it is", () => {
    const report = asReport({ ...period, status: "running", finished: false, pages_read: 2, orders_to_read: 3_000, started_by_you: true });
    expect(report).toMatchObject({ status: "running", pages_read: 2, orders_to_read: 3_000, summary: null });
    expect(asReport({ ...period, status: "done", finished: true, summary: reportSummary })?.summary).toEqual(reportSummary);
  });

  it("reads the task's result as a report awaiting approval, keeps the top five, and marks it as worth checking", () => {
    const top = Array.from({ length: 8 }, (_, i) => ({ name: `P${i}`, detail: "", revenue: 8 - i, share_percent: 1 }));
    const report = asReport({ ...period, report: { total: reportSummary.total, by_month: [], by_product: { top }, by_customer: { top } } });
    expect(report).toMatchObject({ status: "awaiting_approval", checked: false });
    expect(report?.summary?.top_products).toHaveLength(5);
  });

  it("refuses anything without a run and its period", () => {
    for (const value of [null, {}, { run_id: "run-1" }, { ...period, run_id: 7 }]) expect(asReport(value)).toBeNull();
  });
});

describe("the dashboard's data", () => {
  it("accepts a dashboard and refuses anything else", () => {
    expect(asDashboard({ period: { name: null, from: "2026-01-01", to: "2026-01-31" }, panels: [] })).not.toBeNull();
    expect(asDashboard({ panels: [] })).toBeNull();
  });

  it("words a headline number's change, and marks forecast bars", () => {
    expect(kpiOf({ value: 150, money: false, previous: 100, change_percent: 50 })).toEqual({ value: "150", detail: "▲ 50% on 100 before" });
    expect(kpiOf({ value: 1, money: false, previous: 0, change_percent: null }).detail).toBe("Nothing earlier to compare with");
    const bars = barsOf({ style: "columns", points: [{ label: "2026-12", value: 5, estimate: true }] });
    expect(bars[0]).toMatchObject({ label: formatMonth("2026-12"), estimate: true });
    expect(bars[0]!.note).toContain("estimate");
  });
});
