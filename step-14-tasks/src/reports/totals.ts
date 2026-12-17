import * as z from "zod";
import { MAX_MONTHS, monthsOf, type ReportPeriod } from "./period";

// The report's arithmetic: pure functions, with no database and no clock, so
// the same pages always give the same report.
//
// Money is counted in paisa (hundredths of a rupee) as whole numbers until the
// very end. Adding rupees as decimals in JavaScript drifts (0.1 + 0.2 is not
// 0.3), and a report's parts must add up to its total exactly.
//
// Products and customers are known only by their ID here. Their names are
// looked up when the report is saved, so what the Workflow keeps between steps
// (and shows in the Cloudflare dashboard) is IDs and numbers, never a
// customer's name.

/** One month's, product's or customer's sales: `key` is YYYY-MM or an ID. */
export type Total = { key: string; orders: number; units: number; paisa: number };

/** One page of orders, added up. */
export type PageTotals = { months: Total[]; products: Total[]; customers: Total[] };

/** How many products and customers the report names; the rest are added up. */
export const TOP_COUNT = 20;

type Rest = { groups: number; units: number; paisa: number };
type Ranking = { top: Total[]; rest: Rest | null };
export type ReportTotals = {
  total: { orders: number; units: number; paisa: number };
  months: Total[];
  products: Ranking;
  customers: Ranking;
};

/**
 * Adds up the same key across pages. Order counts may be added because a page
 * holds whole orders: no order is on two pages, so none is counted twice.
 */
function merge(lists: Total[][]): Map<string, Total> {
  const sums = new Map<string, Total>();
  for (const t of lists.flat()) {
    const sum = sums.get(t.key) ?? { key: t.key, orders: 0, units: 0, paisa: 0 };
    sums.set(t.key, { key: t.key, orders: sum.orders + t.orders, units: sum.units + t.units, paisa: sum.paisa + t.paisa });
  }
  return sums;
}

/** Biggest first. Equal amounts go by ID, so the order never depends on chance. */
function rank(sums: Map<string, Total>): Ranking {
  const sorted = [...sums.values()].sort((a, b) => b.paisa - a.paisa || Number(a.key) - Number(b.key));
  const others = sorted.slice(TOP_COUNT);
  return {
    top: sorted.slice(0, TOP_COUNT),
    // No order count for the rest: one order can hold several products, so
    // adding the products' counts would count it more than once.
    rest:
      others.length === 0
        ? null
        : {
            groups: others.length,
            units: others.reduce((n, t) => n + t.units, 0),
            paisa: others.reduce((n, t) => n + t.paisa, 0),
          },
  };
}

export function computeTotals(period: ReportPeriod, pages: PageTotals[]): ReportTotals {
  const byMonth = merge(pages.map((p) => p.months));
  // Every month, with zeros for a month that sold nothing.
  const months = monthsOf(period).map((key) => byMonth.get(key) ?? { key, orders: 0, units: 0, paisa: 0 });
  return {
    // An order has one date, so the months' order counts add up to the total.
    total: {
      orders: months.reduce((n, t) => n + t.orders, 0),
      units: months.reduce((n, t) => n + t.units, 0),
      paisa: months.reduce((n, t) => n + t.paisa, 0),
    },
    months,
    products: rank(merge(pages.map((p) => p.products))),
    customers: rank(merge(pages.map((p) => p.customers))),
  };
}

// ---- The saved report ----

const Sales = { units: z.number().int(), revenue: z.number() };
const Ranked = z.object({
  top: z.array(
    z.object({ name: z.string(), detail: z.string(), orders: z.number().int(), ...Sales, share_percent: z.number() }),
  ),
  rest: z.object({ groups: z.number().int(), ...Sales, share_percent: z.number() }).nullable(),
});

/** What sales_reports.report holds. Revenue is in Pakistani rupees. */
export const SalesReport = z.object({
  currency: z.literal("PKR"),
  total: z.object({ orders: z.number().int(), ...Sales }),
  by_month: z.array(z.object({ month: z.string(), orders: z.number().int(), ...Sales })).min(12).max(MAX_MONTHS),
  /** detail is the product's category. */
  by_product: Ranked,
  /** detail is the customer's city. */
  by_customer: Ranked,
});
export type SalesReport = z.infer<typeof SalesReport>;

export type Names = Map<string, { name: string; detail: string }>;

/** The totals with names in place of IDs, and rupees in place of paisa. */
export function buildReport(totals: ReportTotals, products: Names, customers: Names): SalesReport {
  const rupees = (paisa: number) => paisa / 100;
  const share = (paisa: number) => (totals.total.paisa === 0 ? 0 : Math.round((1000 * paisa) / totals.total.paisa) / 10);
  const named = (ranking: Ranking, names: Names) => ({
    top: ranking.top.map((t) => {
      const found = names.get(t.key);
      // Can't happen while order rows point at their product and customer, so
      // stop rather than save a report with a hole in it.
      if (!found) throw new Error("A product or customer in the report has no name.");
      return { ...found, orders: t.orders, units: t.units, revenue: rupees(t.paisa), share_percent: share(t.paisa) };
    }),
    rest: ranking.rest && {
      groups: ranking.rest.groups,
      units: ranking.rest.units,
      revenue: rupees(ranking.rest.paisa),
      share_percent: share(ranking.rest.paisa),
    },
  });
  return SalesReport.parse({
    currency: "PKR",
    total: { orders: totals.total.orders, units: totals.total.units, revenue: rupees(totals.total.paisa) },
    by_month: totals.months.map((t) => ({ month: t.key, orders: t.orders, units: t.units, revenue: rupees(t.paisa) })),
    by_product: named(totals.products, products),
    by_customer: named(totals.customers, customers),
  });
}
