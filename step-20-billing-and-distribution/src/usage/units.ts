// What one tool call costs, in units of the company's monthly allowance
// (src/billing/plans.ts). Tools not listed cost 1.

/** Looking at the plan, paying, and checking on work already paid for cost nothing. */
const FREE: ReadonlySet<string> = new Set([
  "get_my_plan",
  "upgrade_plan",
  "list_my_companies",
  "get_report_status",
  "confirm_sales_report",
  "get_import_status",
]);

const SEARCHES: ReadonlySet<string> = new Set(["search_sales_policy", "find_products", "answer_business_question"]);

/** A yearly sales report; each started year beyond the first costs the same again. */
export const REPORT_UNITS = 25;

export const reportUnits = (months: number | undefined) => REPORT_UNITS * Math.ceil((months ?? 12) / 12);

const ROWS_PER_UNIT = 50;

export function unitsFor(tool: string, args: unknown): number {
  if (FREE.has(tool)) return 0;
  const input = (typeof args === "object" && args !== null ? args : {}) as { csv?: unknown; months?: unknown };
  if (tool === "start_sales_report" || tool === "generate_sales_report") {
    return reportUnits(typeof input.months === "number" ? input.months : undefined);
  }
  if (tool === "bulk_import_orders" && typeof input.csv === "string") {
    const rows = input.csv.split("\n").filter((line) => line.trim() !== "").length - 1; // without the header
    return Math.max(1, Math.ceil(rows / ROWS_PER_UNIT));
  }
  return SEARCHES.has(tool) ? 2 : 1;
}

/** At or above this share of the month's allowance, the person confirms first. */
export const LARGE_SHARE = 0.1;
