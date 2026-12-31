// What the dashboard does with its tool's result: plain functions, so tests can import them.

import type { Bar } from "../shared/bar";

export type Dashboard = {
  currency: string | null;
  stock_value: number;
  unpriced_products: number;
  low_products: number;
  awaiting_approval: number;
  open_orders: number;
  overdue_orders: number;
  movement: { week_start: string; units_in: number; units_out: number }[];
  attention: { kind: "overdue" | "approval" | "low"; po_number: number | null; sku: string | null; title: string; detail: string }[];
  more_attention: number;
};

export function asDashboard(value: unknown): Dashboard | null {
  const v = value as Partial<Dashboard> | null;
  return v && Array.isArray(v.movement) && Array.isArray(v.attention) ? (v as Dashboard) : null;
}

export function movementBars(movement: Dashboard["movement"], side: "units_in" | "units_out", label: (week: string) => string): Bar[] {
  return movement.map((w) => ({ label: label(w.week_start), detail: null, value: w[side], note: `${w[side]} units` }));
}

export const KIND_WORDS = { overdue: "Late", approval: "Approve", low: "Low" } as const;

/** What pressing an item asks the model: fixed words with a number or a SKU, never a name. */
export function askAbout(item: Dashboard["attention"][number]): string {
  return item.po_number === null ? `Open the reorder form for ${item.sku}.` : `Show purchase order ${item.po_number}.`;
}
