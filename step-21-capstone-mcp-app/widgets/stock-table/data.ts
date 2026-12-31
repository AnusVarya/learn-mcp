// What the stock table does with its tool's result: plain functions, so tests can import them.

export type Row = {
  sku: string;
  name: string;
  unit: string;
  on_hand: number;
  on_order: number;
  reorder_point: number;
  low: boolean;
};
export type Page = { products: Row[]; next_cursor: string | null };

export function asPage(value: unknown): Page | null {
  const v = value as Partial<Page> | null;
  return v && Array.isArray(v.products) ? { products: v.products, next_cursor: v.next_cursor ?? null } : null;
}

export const statusOf = (row: Row): "Low" | "On order" | "OK" => (!row.low ? "OK" : row.on_order > 0 ? "On order" : "Low");
