import type { Db } from "../db/client";

// What create_order does, inside one read-write transaction (forTenant with
// { write: true }, src/db/client.ts): find the customer and products, number
// the order, insert it and its lines. If any check fails, OrderRejected is thrown, the transaction is
// rolled back, and nothing is written.

export type NewOrder = {
  /** The customer's exact name or email, any case. */
  customer: string;
  /** YYYY-MM-DD, or null for today (the database's date, UTC). */
  orderDate: string | null;
  /** One entry per product; the tool has already refused repeats. */
  lines: Array<{ product: string; quantity: number }>;
};

export type CreatedOrder = {
  order_id: string;
  order_date: string;
  customer: string;
  customer_email: string;
  city: string;
  lines: Array<{ product: string; quantity: number; unit_price: number; line_total: number }>;
  units: number;
  total: number;
};

/** A reason the order can't be created that the caller can fix, worded for the model. */
export class OrderRejected extends Error {}

// Order numbers continue the company's own series: SO-10001, SO-10002, ...
const FIRST_ORDER_NUMBER = 10001;

export async function createOrder(db: Db, orgId: string, order: NewOrder): Promise<CreatedOrder> {
  // The date: the database's today when none is given, and never in the future.
  const { rows: dates } = await db.query<{ order_date: string; future: boolean }>(
    "SELECT coalesce($1::date, current_date)::text AS order_date, coalesce($1::date, current_date) > current_date AS future",
    [order.orderDate],
  );
  const date = dates[0];
  if (!date || date.future) {
    throw new OrderRejected(`The order date ${order.orderDate} is in the future. Use today or an earlier date, or leave it out for today.`);
  }

  // The customer, by exact name or email. Names aren't unique (emails are),
  // so two customers can share one: then ask which, by email.
  const { rows: customers } = await db.query<{ customer_id: string; name: string; email: string; city: string }>(
    `SELECT customer_id::text, name, email, city FROM customers
     WHERE org_id = $1 AND (lower(name) = lower($2) OR email = lower($2))
     ORDER BY email`,
    [orgId, order.customer],
  );
  if (customers.length === 0) {
    throw new OrderRejected(
      `No customer is called '${order.customer}'. Use the customer's exact name or email; ` +
        "get_sales_summary with group_by customer lists them. New customers can't be added with this tool.",
    );
  }
  if (customers.length > 1) {
    throw new OrderRejected(
      `More than one customer is called '${order.customer}': ${customers.map((c) => `${c.name} (${c.email}, ${c.city})`).join("; ")}. ` +
        "Give the email of the one you mean.",
    );
  }
  const customer = customers[0]!; // checked above: exactly one

  // The products, by exact name, any case.
  const wanted = order.lines.map((line) => line.product.toLowerCase());
  const { rows: products } = await db.query<{ product_id: string; name: string; key: string }>(
    `SELECT product_id::text, name, lower(name) AS key FROM products
     WHERE org_id = $1 AND lower(name) = ANY($2::text[])`,
    [orgId, wanted],
  );
  const byKey = new Map<string, Array<{ product_id: string; name: string }>>();
  for (const p of products) byKey.set(p.key, [...(byKey.get(p.key) ?? []), p]);
  const missing = order.lines.filter((line) => !byKey.has(line.product.toLowerCase())).map((line) => `'${line.product}'`);
  if (missing.length > 0) {
    throw new OrderRejected(
      `No product is called ${missing.join(", ")}. Use each product's exact name; get_sales_summary with ` +
        "group_by product lists them.",
    );
  }
  const ambiguous = [...byKey.values()].filter((matches) => matches.length > 1);
  if (ambiguous.length > 0) {
    throw new OrderRejected(
      `These names match more than one product when case is ignored: ${ambiguous.map((m) => m.map((p) => `'${p.name}'`).join(" and ")).join("; ")}. ` +
        "Use the name with its exact capitals.",
    );
  }
  const productIds = order.lines.map((line) => byKey.get(line.product.toLowerCase())![0]!.product_id);

  // The next order number. Two orders created at the same moment would both
  // see the same highest number, so first take a lock that only this
  // company's order-numbering uses. It's held until this transaction ends,
  // which also makes it safe on a pooled connection (Hyperdrive), where a
  // session-level lock would outlive the request.
  await db.query("SELECT pg_advisory_xact_lock(hashtext('create_order:' || $1))", [orgId]);
  const { rows: next } = await db.query<{ order_id: string }>(
    `SELECT 'SO-' || coalesce(max(substring(order_id FROM 4)::int) + 1, $2::int) AS order_id
     FROM orders WHERE org_id = $1 AND order_id ~ '^SO-[0-9]+$'`,
    [orgId, FIRST_ORDER_NUMBER],
  );
  const orderId = next[0]!.order_id; // an aggregate always returns one row

  await db.query("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, $4)", [
    orgId,
    orderId,
    customer.customer_id,
    date.order_date,
  ]);

  // The lines. unit_price is copied from the product's list_price here, in
  // the same transaction: it's the price this order paid, fixed now, and it
  // stays when the list price changes later (the copy kept on purpose in
  // migration 0005). The model never supplies a price.
  const { rows: lines } = await db.query<{ product: string; quantity: number; unit_price: number; line_total: number }>(
    `WITH inserted AS (
       INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, $2, p.product_id, q.quantity, p.list_price
       FROM unnest($3::bigint[], $4::int[]) AS q(product_id, quantity)
       JOIN products AS p ON p.org_id = $1 AND p.product_id = q.product_id
       RETURNING product_id, quantity, unit_price
     )
     SELECT p.name AS product, i.quantity, i.unit_price::float8 AS unit_price,
            round(i.quantity * i.unit_price, 2)::float8 AS line_total
     FROM inserted AS i
     JOIN products AS p ON p.org_id = $1 AND p.product_id = i.product_id
     ORDER BY p.name`,
    [orgId, orderId, productIds, order.lines.map((line) => line.quantity)],
  );

  return {
    order_id: orderId,
    order_date: date.order_date,
    customer: customer.name,
    customer_email: customer.email,
    city: customer.city,
    lines,
    units: lines.reduce((n, line) => n + line.quantity, 0),
    total: Math.round(lines.reduce((sum, line) => sum + line.line_total * 100, 0)) / 100,
  };
}
