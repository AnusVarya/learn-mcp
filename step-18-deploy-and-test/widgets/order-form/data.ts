// What the order form widget does with its tool's result, in plain functions with
// no React and no DOM. They live here rather than in main.tsx, which mounts
// the widget as soon as it loads, so test/widget-data.test.ts can import them.

export type Customer = { name: string; email: string; city: string };
export type Product = { name: string; category: string; list_price: number };
export type Options = {
  customers: Customer[];
  products: Product[];
  more_customers: boolean;
  more_products: boolean;
  prefill: { customer: string | null; lines: Array<{ product: string; quantity: number }> };
};
export type Created = {
  order_id: string;
  order_date: string;
  customer: string;
  city: string;
  lines: Array<{ product: string; quantity: number; unit_price: number; line_total: number }>;
  units: number;
  total: number;
};
export type Line = { product: string; quantity: string };

export const MAX_LINES = 50;
export const MAX_QUANTITY = 10_000;

// No zod in the widget, to keep it small: check the shapes by hand.
export function asOptions(value: unknown): Options | null {
  if (typeof value !== "object" || value === null) return null;
  const o = value as Partial<Options>;
  if (!Array.isArray(o.customers) || !Array.isArray(o.products)) return null;
  return {
    customers: o.customers,
    products: o.products,
    more_customers: o.more_customers === true,
    more_products: o.more_products === true,
    prefill: { customer: o.prefill?.customer ?? null, lines: Array.isArray(o.prefill?.lines) ? o.prefill.lines : [] },
  };
}
export function asCreated(value: unknown): Created | null {
  if (typeof value !== "object" || value === null) return null;
  const c = value as Partial<Created>;
  return typeof c.order_id === "string" && Array.isArray(c.lines) && typeof c.total === "number" ? (c as Created) : null;
}

/** The model's prefill, matched to the real lists the way create_order matches: name or email, any case. */
export function startingForm(options: Options): { customer: string; lines: Line[] } {
  const wanted = options.prefill.customer?.toLowerCase();
  const matches = wanted
    ? options.customers.filter((c) => c.name.toLowerCase() === wanted || c.email === wanted)
    : [];
  // Two customers can share a name: then leave it for the user to choose.
  const customer = matches.length === 1 ? matches[0]!.email : "";
  const lines = options.prefill.lines
    .map((line) => {
      const product = options.products.find((p) => p.name.toLowerCase() === line.product.toLowerCase());
      return product ? { product: product.name, quantity: String(line.quantity) } : null;
    })
    .filter((line): line is Line => line !== null);
  return { customer, lines: lines.length > 0 ? lines : [{ product: "", quantity: "1" }] };
}

export const quantityOf = (line: Line) => Number(line.quantity);
export const validQuantity = (line: Line) =>
  Number.isInteger(quantityOf(line)) && quantityOf(line) >= 1 && quantityOf(line) <= MAX_QUANTITY;
