// What the task status widget does with its tool's result, in plain functions with
// no React and no DOM. They live here rather than in main.tsx, which mounts
// the widget as soon as it loads, so test/widget-data.test.ts can import them.

export type Month = { month: string; revenue: number };
export type Ranked = { name: string; detail: string; revenue: number; share_percent: number };
export type Summary = {
  total: { orders: number; units: number; revenue: number };
  by_month: Month[];
  top_products: Ranked[];
  top_customers: Ranked[];
};
export type Report = {
  run_id: string;
  status: string;
  period_from: string;
  period_to: string;
  started_by_you: boolean;
  finished: boolean;
  current_step: string | null;
  pages_read: number;
  orders_to_read: number | null;
  error: string | null;
  summary: Summary | null;
  /** False when this came with the task's result, which says nothing about approval: worth one look. */
  checked: boolean;
};

// No zod in the widget (it would double its size), so check the shapes by hand.
export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

export function asSummary(value: unknown): Summary | null {
  if (!isObject(value) || !isObject(value.total)) return null;
  if (!Array.isArray(value.by_month) || !Array.isArray(value.top_products) || !Array.isArray(value.top_customers)) return null;
  return value as Summary;
}

/** Any of the three tools' results as a report, or null if it's something else. */
export function asReport(value: unknown): Report | null {
  if (!isObject(value) || typeof value.run_id !== "string" || typeof value.period_from !== "string" || typeof value.period_to !== "string") return null;
  const base: Report = {
    run_id: value.run_id,
    status: "queued",
    period_from: value.period_from,
    period_to: value.period_to,
    started_by_you: true,
    finished: false,
    current_step: null,
    pages_read: 0,
    orders_to_read: null,
    error: null,
    summary: null,
    checked: true,
  };
  // get_report_status
  if (typeof value.status === "string") {
    return {
      ...base,
      status: value.status,
      started_by_you: value.started_by_you === true,
      finished: value.finished === true,
      current_step: typeof value.current_step === "string" ? value.current_step : null,
      pages_read: typeof value.pages_read === "number" ? value.pages_read : 0,
      orders_to_read: typeof value.orders_to_read === "number" ? value.orders_to_read : null,
      error: typeof value.error === "string" ? value.error : null,
      summary: asSummary(value.summary),
    };
  }
  // The task's result: the whole saved report.
  if (isObject(value.report)) {
    const { total, by_month, by_product, by_customer } = value.report;
    const top = (ranking: unknown) => (isObject(ranking) && Array.isArray(ranking.top) ? ranking.top.slice(0, 5) : null);
    const summary = asSummary({ total, by_month, top_products: top(by_product), top_customers: top(by_customer) });
    return summary && { ...base, status: "awaiting_approval", summary, checked: false };
  }
  // start_sales_report: it has only just been recorded.
  return base;
}
