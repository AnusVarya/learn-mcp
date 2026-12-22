// What the orders table widget does with its tool's result, in plain functions with
// no React and no DOM. They live here rather than in main.tsx, which mounts
// the widget as soon as it loads, so test/widget-data.test.ts can import them.

export type Order = {
  order_id: string;
  order_date: string;
  customer: string;
  city: string;
  lines: number;
  units: number;
  total: number;
};

export type Page = { orders: Order[]; totalMatching: number | null; nextCursor: string | null };

// The widget bundles no zod, to stay small, so it checks the shape by hand.
// A host that passed something else gets a clear message, not a broken table.
export function asPage(value: unknown): Page | null {
  if (typeof value !== "object" || value === null) return null;
  const page = value as Partial<Page>;
  if (!Array.isArray(page.orders)) return null;
  return {
    orders: page.orders,
    totalMatching: typeof page.totalMatching === "number" ? page.totalMatching : null,
    nextCursor: typeof page.nextCursor === "string" ? page.nextCursor : null,
  };
}

// The filters list_orders was called with. A cursor only works with the same
// filters (the server refuses it otherwise), so the next page repeats them.
export const FILTERS = ["from", "to", "customer", "product", "limit"] as const;
export function filtersOf(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(FILTERS.filter((key) => input[key] !== undefined).map((key) => [key, input[key]]));
}

// Dates arrive as YYYY-MM-DD. Read them as UTC so no time zone moves the day.
export const day = new Intl.DateTimeFormat("en-PK", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
export const formatDate = (isoDate: string) => {
  const date = new Date(`${isoDate}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? isoDate : day.format(date);
};
