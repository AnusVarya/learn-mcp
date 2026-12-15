import { Buffer } from "node:buffer";
import * as z from "zod";
import type { Db } from "../db/client";

// The queries and the cursor behind list_orders.
//
// Paging uses a keyset cursor, not OFFSET. Orders are listed newest first,
// ordered by (order_date, order_id), which is unique within a company, and
// the next page starts "after" the last order shown: older date, or the same
// date and a smaller order number. Compared with OFFSET, a page never skips
// or repeats an order when orders are added while someone is paging, and
// page 50 costs the same as page 1 (with the index from migration 0007).

/** What the user can narrow the list by. Null means "no limit". */
export type OrderFilters = {
  from: string | null;
  to: string | null;
  customer: string | null;
  product: string | null;
};

export type OrderRow = {
  order_id: string;
  order_date: string;
  customer: string;
  city: string;
  lines: number;
  units: number;
  total: number;
};

// The cursor is opaque to the model, but it's not a secret: it holds the
// position and the filters it was made with, and nothing the caller couldn't
// see anyway. The company is never in it, so a cursor can't move a caller to
// another company's rows: every query takes the company from the token.
const Cursor = z.object({
  v: z.literal(1),
  date: z.iso.date(),
  id: z.string().min(1).max(100),
  filters: z.object({
    from: z.string().nullable(),
    to: z.string().nullable(),
    customer: z.string().nullable(),
    product: z.string().nullable(),
  }),
});
type Cursor = z.infer<typeof Cursor>;

export function encodeCursor(last: OrderRow, filters: OrderFilters): string {
  const cursor: Cursor = { v: 1, date: last.order_date, id: last.order_id, filters };
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

/** The cursor's position, or why it can't be used. */
export function decodeCursor(
  text: string,
  filters: OrderFilters,
): { ok: true; date: string; id: string } | { ok: false; reason: "invalid" | "different_filters" } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "invalid" };
  }
  const cursor = Cursor.safeParse(parsed);
  if (!cursor.success) return { ok: false, reason: "invalid" };
  // A cursor only makes sense with the filters that made it: with others,
  // "after this order" would skip or repeat orders without anyone noticing.
  if (JSON.stringify(cursor.data.filters) !== JSON.stringify(filters)) return { ok: false, reason: "different_filters" };
  return { ok: true, date: cursor.data.date, id: cursor.data.id };
}

/** Turns typed text into a LIKE pattern that matches it anywhere, treating % and _ as plain characters. */
function contains(text: string | null): string | null {
  return text === null ? null : `%${text.replace(/[\\%_]/g, "\\$&")}%`;
}

// The orders that pass the filters, as one WHERE clause shared by the page
// and the count. Parameters:
//   $1 the company, from the verified token   $2, $3 the date range
//   $4 the customer's name contains this      $5 a product's name contains this
//   $6 the customer's exact email (the customer filter matches either)
// The product filter keeps an order if any of its lines is that product;
// the order's totals still count all of its lines.
const MATCHING_ORDERS = `
  FROM orders AS o
  JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  WHERE o.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)
    AND ($4::text IS NULL OR cu.name ILIKE $4 OR cu.email = lower($6::text))
    AND ($5::text IS NULL OR EXISTS (
      SELECT 1 FROM order_items AS i
      JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
      WHERE i.org_id = $1 AND i.order_id = o.order_id AND p.name ILIKE $5
    ))`;

// One page: first pick the page's orders by walking the index (cheap), then
// add up only those orders' lines. $7, $8 are the cursor's date and order
// number (null for the first page) and $9 the number of rows to fetch.
const PAGE_SQL = `
  WITH page AS (
    SELECT o.order_id, o.order_date, cu.name AS customer, cu.city
    ${MATCHING_ORDERS}
      AND ($7::date IS NULL OR (o.order_date, o.order_id) < ($7::date, $8::text))
    ORDER BY o.order_date DESC, o.order_id DESC
    LIMIT $9
  )
  SELECT pg.order_id, pg.order_date::text AS order_date, pg.customer, pg.city,
         count(*)::int AS lines, sum(i.quantity)::int AS units,
         round(sum(i.quantity * i.unit_price), 2)::float8 AS total
  FROM page AS pg
  JOIN order_items AS i ON i.org_id = $1 AND i.order_id = pg.order_id
  GROUP BY pg.order_id, pg.order_date, pg.customer, pg.city
  ORDER BY pg.order_date DESC, pg.order_id DESC`;

// How many orders match in all: the same filters, no cursor, parameters $1 to $6.
const COUNT_SQL = `SELECT count(*)::int AS n ${MATCHING_ORDERS}`;

/**
 * One page of the company's orders, plus whether there are more, and on the
 * first page only, how many orders match in all (later pages skip the count,
 * because the model has it already).
 */
export async function listOrders(
  db: Db,
  orgId: string,
  filters: OrderFilters,
  after: { date: string; id: string } | null,
  limit: number,
): Promise<{ rows: OrderRow[]; hasMore: boolean; totalMatching: number | null }> {
  const filterParams = [
    orgId,
    filters.from,
    filters.to,
    contains(filters.customer),
    contains(filters.product),
    filters.customer,
  ];
  // Fetch one row more than the page: if it comes back, there is another page.
  const pageParams = [...filterParams, after?.date ?? null, after?.id ?? null, limit + 1];
  const { rows } = await db.query<OrderRow>(PAGE_SQL, pageParams);
  const totalMatching = after ? null : ((await db.query<{ n: number }>(COUNT_SQL, filterParams)).rows[0]?.n ?? 0);
  return { rows: rows.slice(0, limit), hasMore: rows.length > limit, totalMatching };
}
