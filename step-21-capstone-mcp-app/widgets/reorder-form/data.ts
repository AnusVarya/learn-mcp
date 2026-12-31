// What the reorder form does with its tool's result: plain functions, so tests can import them.

export type Product = {
  sku: string;
  name: string;
  unit: string;
  unit_cost: number;
  min_order_quantity: number;
  preferred: boolean;
  on_hand: number;
  on_order: number;
  on_draft: number;
  reorder_point: number;
  reorder_quantity: number;
};
export type Supplier = { name: string; lead_time_days: number; products: Product[] };
export type Options = {
  currency: string | null;
  suppliers: Supplier[];
  more: boolean;
  prefill: { supplier: string | null; lines: { sku: string; quantity: number }[] };
};
export type Line = { sku: string; quantity: string };

export const MAX_LINES = 50;

export function asOptions(value: unknown): Options | null {
  const v = value as Partial<Options> | null;
  if (!v || !Array.isArray(v.suppliers)) return null;
  return {
    currency: v.currency ?? null,
    suppliers: v.suppliers,
    more: v.more === true,
    prefill: { supplier: v.prefill?.supplier ?? null, lines: v.prefill?.lines ?? [] },
  };
}

/** Low, counting what is already on its way or drafted, so nothing is ordered twice. */
export const needsOrder = (p: Product) => p.on_hand + p.on_order + p.on_draft <= p.reorder_point;

/** The usual quantity, but never under the supplier's minimum. */
export const suggestedQuantity = (p: Product) => Math.max(p.reorder_quantity, p.min_order_quantity);

/** The lines a supplier's order starts with: what needs ordering and is theirs to supply first. */
export function suggestedLines(supplier: Supplier): Line[] {
  return supplier.products
    .filter((p) => p.preferred && needsOrder(p))
    .slice(0, MAX_LINES)
    .map((p) => ({ sku: p.sku, quantity: String(suggestedQuantity(p)) }));
}

const BLANK: Line = { sku: "", quantity: "1" };

/** The supplier and lines to open with: what the user named, or else the supplier with the most to order. */
export function startingForm(options: Options): { supplier: string; lines: Line[] } {
  const { prefill, suppliers } = options;
  const wanted = prefill.lines.map((l) => l.sku);
  // Most of the named products, then most that need ordering.
  const score = (s: Supplier) => s.products.filter((p) => wanted.includes(p.sku)).length * 1000 + suggestedLines(s).length;
  const chosen =
    suppliers.find((s) => s.name === prefill.supplier) ?? [...suppliers].sort((a, b) => score(b) - score(a))[0];
  if (!chosen) return { supplier: "", lines: [BLANK] };
  const named = prefill.lines
    .filter((l) => chosen.products.some((p) => p.sku === l.sku))
    .map((l) => ({ sku: l.sku, quantity: String(l.quantity) }));
  const lines = prefill.lines.length > 0 ? named : suggestedLines(chosen);
  return { supplier: chosen.name, lines: lines.length > 0 ? lines : [BLANK] };
}

/** What stops the order being sent, one line each. */
export function problems(supplier: Supplier | undefined, lines: Line[]): string[] {
  if (!supplier) return ["Choose a supplier."];
  const out: string[] = [];
  if (lines.some((l) => !l.sku)) out.push("Choose a product on every line, or remove the empty line.");
  for (const line of lines) {
    const product = supplier.products.find((p) => p.sku === line.sku);
    if (!product) continue;
    const quantity = Number(line.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1_000_000) out.push(`${product.sku}: enter a whole quantity.`);
    else if (quantity < product.min_order_quantity) out.push(`${product.sku}: the smallest order is ${product.min_order_quantity}.`);
  }
  return out;
}

export function orderTotal(supplier: Supplier | undefined, lines: Line[]): number {
  return lines.reduce((sum, l) => {
    const price = supplier?.products.find((p) => p.sku === l.sku)?.unit_cost ?? 0;
    const quantity = Number(l.quantity);
    return sum + (quantity > 0 ? price * quantity : 0);
  }, 0);
}
