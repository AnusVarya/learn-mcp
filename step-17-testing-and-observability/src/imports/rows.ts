import * as z from "zod";
import type { NewOrder } from "../sales/create-order";
import { MAX_QUANTITY } from "../sales/order-limits";
import type { ImportRow } from "./plan";

// What the queue consumer checks in each order's rows before it creates
// anything: the meaning of the values, which bulk_import_orders left alone.
// An order is all or nothing, like create_order: if any of its rows has a
// problem, none of its rows becomes an order, and each row is told why.

/** An order's rows, in CSV order, grouped by order_ref. */
export function groupOrders(rows: ImportRow[]): Array<{ ref: string; rows: ImportRow[] }> {
  const orders = new Map<string, ImportRow[]>();
  for (const row of rows) orders.set(row.order_ref, [...(orders.get(row.order_ref) ?? []), row]);
  return [...orders].map(([ref, lines]) => ({ ref, rows: lines }));
}

const IsoDate = z.iso.date();

export type CheckedOrder = { ok: true; order: NewOrder } | { ok: false; reasons: Map<number, string> };

export function checkOrder(ref: string, rows: ImportRow[]): CheckedOrder {
  const problems = new Map<number, string>();
  const first = rows[0]!; // groupOrders never makes an empty order

  const seen = new Map<string, number>();
  for (const row of rows) {
    const own: string[] = [];
    if (row.customer === "") own.push("customer is empty");
    else if (row.customer.toLowerCase() !== first.customer.toLowerCase()) {
      own.push(`customer '${row.customer}' differs from row ${first.row}'s '${first.customer}' (one order has one customer)`);
    }
    if (row.order_date !== "" && !IsoDate.safeParse(row.order_date).success) {
      own.push(`order_date '${row.order_date}' isn't a date in YYYY-MM-DD form`);
    } else if (row.order_date !== first.order_date) {
      own.push(`order_date '${row.order_date}' differs from row ${first.row}'s '${first.order_date}' (one order has one date)`);
    }
    if (row.product === "") own.push("product is empty");
    else {
      const earlier = seen.get(row.product.toLowerCase());
      if (earlier !== undefined) own.push(`product '${row.product}' is already in row ${earlier}; give each product once, with its total quantity`);
      else seen.set(row.product.toLowerCase(), row.row);
    }
    const quantity = /^[0-9]+$/.test(row.quantity) ? Number(row.quantity) : Number.NaN;
    if (!(quantity >= 1 && quantity <= MAX_QUANTITY)) {
      own.push(`quantity '${row.quantity}' must be a whole number from 1 to ${MAX_QUANTITY.toLocaleString("en-US")}`);
    }
    if (own.length > 0) problems.set(row.row, `Order ${ref} wasn't created: row ${row.row}'s ${own.join("; and ")}.`);
  }

  if (problems.size > 0) {
    const named = [...problems.keys()].join(", ");
    const reasons = new Map<number, string>();
    for (const row of rows) {
      reasons.set(row.row, problems.get(row.row) ?? `Order ${ref} wasn't created because of a problem in row${problems.size > 1 ? "s" : ""} ${named}; this row is fine.`);
    }
    return { ok: false, reasons };
  }
  return {
    ok: true,
    order: {
      customer: first.customer,
      orderDate: first.order_date === "" ? null : first.order_date,
      lines: rows.map((row) => ({ product: row.product, quantity: Number(row.quantity) })),
    },
  };
}

/** The same reason for every row of an order (a rejection from createOrder, say). */
export function sameReason(rows: ImportRow[], reason: string): Map<number, string> {
  return new Map(rows.map((row) => [row.row, reason]));
}
