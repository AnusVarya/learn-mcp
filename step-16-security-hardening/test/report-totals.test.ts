import { describe, expect, it } from "vitest";
import { monthsOf, needsConfirmation, reportPeriod } from "../src/reports/period";
import { buildReport, computeTotals, type Names, type PageTotals, TOP_COUNT } from "../src/reports/totals";

// The sales report's arithmetic (step 13), with no database: which year it
// covers, and adding the pages up.

describe("which year a report covers", () => {
  it("is the last 12 complete months by default", () => {
    expect(reportPeriod(new Date("2026-12-15T10:00:00Z"))).toEqual({ from: "2025-12-01", to: "2026-11-30" });
    expect(reportPeriod(new Date("2026-01-01T00:00:00Z"))).toEqual({ from: "2025-01-01", to: "2025-12-31" });
    // Ends on 29 February in a leap year.
    expect(reportPeriod(new Date("2028-03-31T23:59:59Z"))).toEqual({ from: "2027-03-01", to: "2028-02-29" });
  });

  it("is a calendar year when one is named", () => {
    expect(reportPeriod(new Date("2026-12-15T10:00:00Z"), 2025)).toEqual({ from: "2025-01-01", to: "2025-12-31" });
  });

  it("can be longer: from January of a year, or back from the last complete month", () => {
    const now = new Date("2026-12-15T10:00:00Z");
    expect(reportPeriod(now, 2025, 24)).toEqual({ from: "2025-01-01", to: "2026-12-31" });
    expect(reportPeriod(now, 2025, 18)).toEqual({ from: "2025-01-01", to: "2026-06-30" });
    expect(reportPeriod(now, undefined, 18)).toEqual({ from: "2025-06-01", to: "2026-11-30" });
    expect(reportPeriod(now, undefined, 36)).toEqual({ from: "2023-12-01", to: "2026-11-30" });
    for (const months of [12, 13, 18, 24, 36]) {
      const period = reportPeriod(now, undefined, months);
      expect(monthsOf(period)).toHaveLength(months);
      expect(monthsOf(period).at(-1)).toBe("2026-11");
      expect(needsConfirmation(period)).toBe(months > 12);
    }
  });

  it("has 12 months by default, across a new year too", () => {
    const months = monthsOf({ from: "2025-12-01", to: "2026-11-30" });
    expect(months).toHaveLength(12);
    expect([months[0], months[1], months[11]]).toEqual(["2025-12", "2026-01", "2026-11"]);
  });
});

const period = { from: "2025-12-01", to: "2026-11-30" };
const t = (key: string, orders: number, units: number, paisa: number) => ({ key, orders, units, paisa });

describe("adding up the pages", () => {
  const pages: PageTotals[] = [
    { months: [t("2025-12", 2, 5, 10)], products: [t("1", 2, 3, 4), t("2", 1, 2, 6)], customers: [t("7", 2, 5, 10)] },
    { months: [t("2025-12", 1, 1, 20), t("2026-02", 1, 4, 70)], products: [t("2", 2, 5, 90)], customers: [t("7", 1, 1, 20), t("8", 1, 4, 70)] },
  ];

  it("adds a month that spans two pages, and fills empty months with zeros", () => {
    const totals = computeTotals(period, pages);
    expect(totals.total).toEqual({ orders: 4, units: 10, paisa: 100 });
    expect(totals.months).toHaveLength(12);
    expect(totals.months[0]).toEqual(t("2025-12", 3, 6, 30));
    expect(totals.months[1]).toEqual(t("2026-01", 0, 0, 0));
    expect(totals.products.top).toEqual([t("2", 3, 7, 96), t("1", 2, 3, 4)]);
    expect(totals.customers.top).toEqual([t("8", 1, 4, 70), t("7", 3, 6, 30)]);
  });

  it("gives the same answer every time, and leaves the saved pages alone", () => {
    const before = structuredClone(pages);
    expect(computeTotals(period, pages)).toEqual(computeTotals(period, pages));
    expect(pages).toEqual(before);
  });

  it("names the biggest and adds up the rest, so the parts equal the total", () => {
    const products = Array.from({ length: TOP_COUNT + 5 }, (_, i) => t(String(i + 1), 1, 1, 333));
    const all = 333 * products.length;
    const totals = computeTotals(period, [{ months: [t("2026-03", 25, 25, all)], products, customers: [t("7", 25, 25, all)] }]);
    expect(totals.products.top.map((p) => p.key)).toEqual(products.slice(0, TOP_COUNT).map((p) => p.key)); // ties go by ID
    expect(totals.products.rest).toEqual({ groups: 5, units: 5, paisa: 5 * 333 });
    expect(totals.products.top.reduce((n, p) => n + p.paisa, 0) + totals.products.rest!.paisa).toBe(totals.total.paisa);
  });

  it("copes with a year with no sales", () => {
    const totals = computeTotals(period, [{ months: [], products: [], customers: [] }]);
    const report = buildReport(totals, new Map(), new Map());
    expect(report.total).toEqual({ orders: 0, units: 0, revenue: 0 });
    expect(report.by_month).toHaveLength(12);
    expect(report.by_product).toEqual({ top: [], rest: null });
  });

  it("puts in names and rupees, and refuses to leave a name out", () => {
    const products: Names = new Map([
      ["1", { name: "Saffron 1g", detail: "Spices" }],
      ["2", { name: "Basmati Rice 5kg", detail: "Grains" }],
    ]);
    const customers: Names = new Map([
      ["7", { name: "Gulshan Mart", detail: "Karachi" }],
      ["8", { name: "Liberty Grocers", detail: "Lahore" }],
    ]);
    const report = buildReport(computeTotals(period, pages), products, customers);
    expect(report.by_product.top[0]).toEqual({ name: "Basmati Rice 5kg", detail: "Grains", orders: 3, units: 7, revenue: 0.96, share_percent: 96 });
    expect(() => buildReport(computeTotals(period, pages), products, new Map())).toThrow(/has no name/);
  });
});
