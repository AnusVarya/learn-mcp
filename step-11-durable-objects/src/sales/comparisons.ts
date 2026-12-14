import type { Db } from "../db/client";
import type { Row } from "./results";

// What compare_designs can compare: one question asked twice, once of the
// flat spreadsheet (staging.flat_sales, migration 0001) the way someone with
// only the sheet would ask it, and once of the normalized tables (0005).
// Like the business questions, every query is fixed and takes only the
// company ($1), from the signed-in user's identity.
//
// The flat queries can only add up rows whose cells hold one value: a cell
// like '1850.00, 1440.00' isn't a number. So they skip the rows with several
// products in one cell, exactly as a spreadsheet formula would choke on them.

/** Flat rows whose price and quantity can be read as numbers. */
const READABLE_FLAT_ROWS = `staging.flat_sales WHERE org_id = $1 AND product_name NOT LIKE '%,%'`;

export type Comparison = {
  title: string;
  description: string;
  /** The column that identifies a row in both results, such as 'city'. */
  key: string;
  /** The columns compared between the two results. */
  compare: string[];
  flatSql: string;
  normalizedSql: string;
};

export const COMPARISONS = {
  total_revenue: {
    title: "Total revenue",
    description: "the company's total orders and revenue",
    key: "total",
    compare: ["orders", "revenue"],
    flatSql: `
      SELECT 'all orders' AS total, count(DISTINCT order_id)::int AS orders,
             round(coalesce(sum(unit_price::numeric * quantity::int), 0), 2)::float8 AS revenue
      FROM ${READABLE_FLAT_ROWS}`,
    normalizedSql: `
      SELECT 'all orders' AS total, count(DISTINCT order_id)::int AS orders,
             round(coalesce(sum(quantity * unit_price), 0), 2)::float8 AS revenue
      FROM order_items WHERE org_id = $1`,
  },
  revenue_by_city: {
    title: "Revenue by city",
    description: "orders and revenue for each city",
    key: "city",
    compare: ["orders", "revenue"],
    flatSql: `
      SELECT customer_city AS city, count(DISTINCT order_id)::int AS orders,
             round(sum(unit_price::numeric * quantity::int), 2)::float8 AS revenue
      FROM ${READABLE_FLAT_ROWS}
      GROUP BY customer_city ORDER BY revenue DESC, city LIMIT 50`,
    normalizedSql: `
      SELECT cu.city, count(DISTINCT o.order_id)::int AS orders,
             round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
      FROM orders AS o
      JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
      JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE o.org_id = $1
      GROUP BY cu.city ORDER BY revenue DESC, city LIMIT 50`,
  },
  customer_cities: {
    title: "Each customer's city",
    description: "the city recorded for each customer",
    key: "customer",
    compare: ["cities"],
    flatSql: `
      SELECT customer_name AS customer,
             string_agg(DISTINCT customer_city, ', ' ORDER BY customer_city) AS cities
      FROM staging.flat_sales WHERE org_id = $1
      GROUP BY customer_email, customer_name ORDER BY customer LIMIT 50`,
    normalizedSql: `
      SELECT name AS customer, city AS cities
      FROM customers WHERE org_id = $1 ORDER BY customer LIMIT 50`,
  },
  top_products: {
    title: "Sales by product",
    description: "units and revenue for each product",
    key: "product",
    compare: ["units", "revenue"],
    flatSql: `
      SELECT product_name AS product, sum(quantity::int)::int AS units,
             round(sum(unit_price::numeric * quantity::int), 2)::float8 AS revenue
      FROM ${READABLE_FLAT_ROWS}
      GROUP BY product_name ORDER BY revenue DESC, product LIMIT 50`,
    normalizedSql: `
      SELECT p.name AS product, sum(i.quantity)::int AS units,
             round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
      FROM order_items AS i
      JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
      WHERE i.org_id = $1
      GROUP BY p.product_id, p.name ORDER BY revenue DESC, product LIMIT 50`,
  },
  product_prices: {
    title: "Product prices",
    description: "the prices each product was sold at (and, normalized, today's list price)",
    key: "product",
    compare: ["prices"],
    flatSql: `
      SELECT product_name AS product,
             string_agg(DISTINCT unit_price, ', ' ORDER BY unit_price) AS prices
      FROM staging.flat_sales WHERE org_id = $1
      GROUP BY product_name ORDER BY product LIMIT 50`,
    normalizedSql: `
      SELECT p.name AS product, p.list_price::float8 AS list_price,
             string_agg(DISTINCT i.unit_price::text, ', ' ORDER BY i.unit_price::text) AS prices
      FROM products AS p
      LEFT JOIN order_items AS i ON i.org_id = p.org_id AND i.product_id = p.product_id
      WHERE p.org_id = $1
      GROUP BY p.product_id, p.name, p.list_price ORDER BY product LIMIT 50`,
  },
} satisfies Record<string, Comparison>;

export type ComparisonName = keyof typeof COMPARISONS;
export const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];

/** How the two results differ, row by row, in plain sentences. */
export function describeDifferences(comparison: Comparison, flat: Row[], normalized: Row[]): string[] {
  const byKey = (rows: Row[]) => new Map(rows.map((row) => [String(row[comparison.key]), row]));
  const flatRows = byKey(flat);
  const normalizedRows = byKey(normalized);
  const differences: string[] = [];
  for (const [key, row] of flatRows) {
    const other = normalizedRows.get(key);
    if (!other) {
      differences.push(`'${key}' appears only in the flat sheet.`);
      continue;
    }
    for (const column of comparison.compare) {
      if (String(row[column] ?? "") !== String(other[column] ?? "")) {
        differences.push(`${key}: ${column} is ${row[column] ?? "missing"} in the flat sheet, ${other[column] ?? "missing"} normalized.`);
      }
    }
  }
  for (const key of normalizedRows.keys()) {
    if (!flatRows.has(key)) differences.push(`'${key}' appears only in the normalized tables.`);
  }
  return differences;
}

type FlatProblems = {
  rows: number;
  list_orders: string[];
  split_customers: Array<{ customer: string; cities: string }>;
  repriced_products: Array<{ product: string; prices: string }>;
};

/**
 * The anomalies in this company's flat sheet, found by fixed queries. Returns
 * null when the company has no sheet rows at all (nothing to compare).
 */
export async function findFlatAnomalies(db: Db, orgId: string): Promise<string[] | null> {
  const { rows } = await db.query<FlatProblems>(
    `SELECT
       (SELECT count(*)::int FROM staging.flat_sales WHERE org_id = $1) AS rows,
       (SELECT coalesce(array_agg(order_id ORDER BY order_id), '{}')
          FROM staging.flat_sales WHERE org_id = $1 AND product_name LIKE '%,%') AS list_orders,
       (SELECT coalesce(json_agg(x ORDER BY x.customer), '[]') FROM (
          SELECT customer_name AS customer, string_agg(DISTINCT customer_city, ', ' ORDER BY customer_city) AS cities
          FROM staging.flat_sales WHERE org_id = $1
          GROUP BY customer_email, customer_name HAVING count(DISTINCT customer_city) > 1) AS x) AS split_customers,
       (SELECT coalesce(json_agg(x ORDER BY x.product), '[]') FROM (
          SELECT product_name AS product, string_agg(DISTINCT unit_price, ', ' ORDER BY unit_price) AS prices
          FROM ${READABLE_FLAT_ROWS}
          GROUP BY product_name HAVING count(DISTINCT unit_price) > 1) AS x) AS repriced_products`,
    [orgId],
  );
  const found = rows[0];
  if (!found || found.rows === 0) return null;

  const anomalies: string[] = [];
  if (found.list_orders.length > 0) {
    anomalies.push(
      `${found.list_orders.length} row(s) put several products in one cell (orders ${found.list_orders.join(", ")}). ` +
        "A cell like '1850.00, 1440.00' isn't a number, so the flat results leave these orders out. " +
        "That breaks first normal form (one value per cell).",
    );
  }
  for (const { customer, cities } of found.split_customers) {
    anomalies.push(
      `${customer} has more than one city in the sheet (${cities}): the city is typed on every row, and was ` +
        "updated on some rows and not others (an update anomaly). The normalized design stores it once, on the customer.",
    );
  }
  for (const { product, prices } of found.repriced_products) {
    anomalies.push(
      `${product} appears at several prices (${prices}). The sheet can't tell a price change from a typing mistake; ` +
        "the normalized design keeps today's list price on products and the price each order paid on order_items.",
    );
  }
  anomalies.push(
    "The sheet also can't hold a customer or product that has no orders yet (an insert anomaly), and deleting a " +
      "customer's only order erases the customer too (a delete anomaly). In the normalized design each has a table of its own.",
  );
  return anomalies;
}
