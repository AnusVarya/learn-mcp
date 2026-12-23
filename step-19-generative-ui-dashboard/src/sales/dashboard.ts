import type { Db } from "../db/client";
import type { Range } from "./periods";
import { LINES, QUESTIONS } from "./questions";

// The queries behind show_dashboard that no other tool already has. The same
// rules as questions.ts: fixed SQL, $1 is the company from the verified token,
// $2 and $3 the dates, and every join repeats the company.

export type Totals = { orders: number; units: number; revenue: number };

export async function totals(db: Db, orgId: string, range: Range): Promise<Totals> {
  const { rows } = await db.query<Totals>(
    `WITH ${LINES}
     SELECT count(DISTINCT order_id)::int AS orders, coalesce(sum(quantity), 0)::int AS units,
            round(coalesce(sum(line_total), 0), 2)::float8 AS revenue
     FROM lines`,
    [orgId, range.from, range.to],
  );
  return rows[0] ?? { orders: 0, units: 0, revenue: 0 };
}

export type Ranked = { label: string; revenue: number };

/** Revenue by product category or customer city, biggest first. */
export async function revenueBy(db: Db, orgId: string, range: Range, by: "category" | "city", limit: number): Promise<Ranked[]> {
  const sql = {
    category: `
      SELECT c.name AS label, sum(l.line_total) AS revenue
      FROM lines AS l
      JOIN products AS p ON p.org_id = $1 AND p.product_id = l.product_id
      JOIN categories AS c ON c.org_id = $1 AND c.category_id = p.category_id
      GROUP BY c.name`,
    city: `
      SELECT cu.city AS label, sum(l.line_total) AS revenue
      FROM lines AS l
      JOIN customers AS cu ON cu.org_id = $1 AND cu.customer_id = l.customer_id
      GROUP BY cu.city`,
  }[by];
  const { rows } = await db.query<Ranked>(
    `WITH ${LINES}, groups AS (${sql})
     SELECT label, round(revenue, 2)::float8 AS revenue FROM groups ORDER BY revenue DESC, label LIMIT $4`,
    [orgId, range.from, range.to, limit],
  );
  return rows;
}

export type LargeOrder = { order: string; date: string; customer: string; total: number };

/** Orders whose total is at or above the company's threshold, biggest first. */
export async function largeOrders(db: Db, orgId: string, range: Range, threshold: number, limit: number): Promise<LargeOrder[]> {
  const { rows } = await db.query<LargeOrder>(
    `WITH ${LINES}
     SELECT l.order_id AS order, l.order_date::text AS date, cu.name AS customer,
            round(sum(l.line_total), 2)::float8 AS total
     FROM lines AS l
     JOIN customers AS cu ON cu.org_id = $1 AND cu.customer_id = l.customer_id
     GROUP BY l.order_id, l.order_date, cu.name
     HAVING sum(l.line_total) >= $4
     ORDER BY total DESC, l.order_id LIMIT $5`,
    [orgId, range.from, range.to, threshold, limit],
  );
  return rows;
}

export type RepeatCustomer = { customer: string; city: string; orders: number; revenue: number };

/** Customers with two or more orders in the range, most orders first. */
export async function repeatCustomers(db: Db, orgId: string, range: Range, limit: number): Promise<RepeatCustomer[]> {
  const { rows } = await db.query<RepeatCustomer>(
    `WITH ${LINES}
     SELECT cu.name AS customer, cu.city, count(DISTINCT l.order_id)::int AS orders,
            round(sum(l.line_total), 2)::float8 AS revenue
     FROM lines AS l
     JOIN customers AS cu ON cu.org_id = $1 AND cu.customer_id = l.customer_id
     GROUP BY cu.customer_id, cu.name, cu.city
     HAVING count(DISTINCT l.order_id) >= 2
     ORDER BY orders DESC, revenue DESC, customer LIMIT $4`,
    [orgId, range.from, range.to, limit],
  );
  return rows;
}

export type SlowProduct = { product: string; category: string; units: number; revenue: number };

/** The fewest units first, products with no sales included (the same query answer_business_question uses). */
export async function slowProducts(db: Db, orgId: string, range: Range, limit: number): Promise<SlowProduct[]> {
  const { rows } = await db.query<SlowProduct>(QUESTIONS.least_sold_products.sql, [orgId, range.from, range.to, limit]);
  return rows;
}

/** Revenue for each month from `from` to `to` that has orders, and the month of the company's first order. */
export async function monthlyRevenue(db: Db, orgId: string, range: Range): Promise<{ months: Array<{ month: string; revenue: number }>; firstMonth: string | null }> {
  const { rows: months } = await db.query<{ month: string; revenue: number }>(
    `WITH ${LINES}
     SELECT to_char(date_trunc('month', order_date), 'YYYY-MM') AS month, round(sum(line_total), 2)::float8 AS revenue
     FROM lines GROUP BY 1 ORDER BY 1`,
    [orgId, range.from, range.to],
  );
  const { rows } = await db.query<{ month: string | null }>("SELECT to_char(min(order_date), 'YYYY-MM') AS month FROM orders WHERE org_id = $1", [orgId]);
  return { months, firstMonth: rows[0]?.month ?? null };
}
