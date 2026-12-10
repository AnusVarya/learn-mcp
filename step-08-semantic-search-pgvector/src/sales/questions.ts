// The ten business questions answer_business_question can answer. Each is a
// fixed SQL query that we wrote and reviewed; the model only picks one by
// name and may narrow it with dates and a row limit, which are passed as
// parameters. It can never send SQL of its own.
//
// Every query takes the same four parameters:
//   $1  the company (org_id), from the signed-in user's verified identity
//   $2  the first order date to include, or null for no limit
//   $3  the last order date to include, or null for no limit
//   $4  the most rows to return
// and every join repeats the company, so no row of another company can be
// reached (the company is in every key, migration 0005).

/**
 * Order lines of the company's orders in the date range, the base of every
 * question, and of get_sales_summary (src/sales/summary.ts).
 */
export const LINES = `
  lines AS (
    SELECT o.order_id, o.order_date, o.customer_id, i.product_id, i.quantity, i.unit_price,
           i.quantity * i.unit_price AS line_total
    FROM orders AS o
    JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
    WHERE o.org_id = $1
      AND ($2::date IS NULL OR o.order_date >= $2::date)
      AND ($3::date IS NULL OR o.order_date <= $3::date)
  )`;

export type Question = { title: string; description: string; sql: string };

export const QUESTIONS = {
  monthly_revenue: {
    title: "Revenue by month",
    description: "orders and revenue for each month (the most recent months, oldest first)",
    sql: `WITH ${LINES}
      SELECT month, orders, revenue FROM (
        SELECT to_char(date_trunc('month', order_date), 'YYYY-MM') AS month,
               count(DISTINCT order_id)::int AS orders,
               round(sum(line_total), 2)::float8 AS revenue
        FROM lines GROUP BY 1 ORDER BY 1 DESC LIMIT $4
      ) AS recent ORDER BY month`,
  },
  top_products: {
    title: "Best-selling products",
    description: "products by revenue, with their category and units sold",
    sql: `WITH ${LINES}
      SELECT p.name AS product, c.name AS category,
             sum(l.quantity)::int AS units, round(sum(l.line_total), 2)::float8 AS revenue
      FROM lines AS l
      JOIN products AS p ON p.org_id = $1 AND p.product_id = l.product_id
      JOIN categories AS c ON c.org_id = $1 AND c.category_id = p.category_id
      GROUP BY p.product_id, p.name, c.name
      ORDER BY revenue DESC, product LIMIT $4`,
  },
  least_sold_products: {
    title: "Slowest-selling products",
    description: "products by units sold, fewest first, including products with no sales at all",
    sql: `WITH ${LINES}
      SELECT p.name AS product, c.name AS category,
             coalesce(sum(l.quantity), 0)::int AS units,
             round(coalesce(sum(l.line_total), 0), 2)::float8 AS revenue
      FROM products AS p
      JOIN categories AS c ON c.org_id = $1 AND c.category_id = p.category_id
      LEFT JOIN lines AS l ON l.product_id = p.product_id
      WHERE p.org_id = $1
      GROUP BY p.product_id, p.name, c.name
      ORDER BY units, revenue, product LIMIT $4`,
  },
  top_customers: {
    title: "Best customers",
    description: "customers by revenue, with their city and number of orders",
    sql: `WITH ${LINES}
      SELECT cu.name AS customer, cu.city,
             count(DISTINCT l.order_id)::int AS orders, round(sum(l.line_total), 2)::float8 AS revenue
      FROM lines AS l
      JOIN customers AS cu ON cu.org_id = $1 AND cu.customer_id = l.customer_id
      GROUP BY cu.customer_id, cu.name, cu.city
      ORDER BY revenue DESC, customer LIMIT $4`,
  },
  revenue_by_category: {
    title: "Revenue by category",
    description: "units, revenue and share of total revenue for each product category",
    sql: `WITH ${LINES}
      SELECT c.name AS category, sum(l.quantity)::int AS units,
             round(sum(l.line_total), 2)::float8 AS revenue,
             round(100 * sum(l.line_total) / sum(sum(l.line_total)) OVER (), 1)::float8 AS share_percent
      FROM lines AS l
      JOIN products AS p ON p.org_id = $1 AND p.product_id = l.product_id
      JOIN categories AS c ON c.org_id = $1 AND c.category_id = p.category_id
      GROUP BY c.category_id, c.name
      ORDER BY revenue DESC, category LIMIT $4`,
  },
  revenue_by_city: {
    title: "Revenue by city",
    description: "customers, orders and revenue for each city, using each customer's current city",
    sql: `WITH ${LINES}
      SELECT cu.city, count(DISTINCT cu.customer_id)::int AS customers,
             count(DISTINCT l.order_id)::int AS orders, round(sum(l.line_total), 2)::float8 AS revenue
      FROM lines AS l
      JOIN customers AS cu ON cu.org_id = $1 AND cu.customer_id = l.customer_id
      GROUP BY cu.city
      ORDER BY revenue DESC, city LIMIT $4`,
  },
  average_order_value: {
    title: "Average order value",
    description: "number of orders, total revenue, average order value and the largest order",
    sql: `WITH ${LINES},
      order_totals AS (SELECT order_id, sum(line_total) AS total FROM lines GROUP BY order_id)
      SELECT count(*)::int AS orders, round(coalesce(sum(total), 0), 2)::float8 AS revenue,
             round(avg(total), 2)::float8 AS average_order_value, round(max(total), 2)::float8 AS largest_order
      FROM order_totals LIMIT $4`,
  },
  repeat_customers: {
    title: "Repeat customers",
    description: "customers with more than one order, with their first and last order dates",
    sql: `WITH ${LINES}
      SELECT cu.name AS customer, cu.city, count(DISTINCT l.order_id)::int AS orders,
             min(l.order_date)::text AS first_order, max(l.order_date)::text AS last_order
      FROM lines AS l
      JOIN customers AS cu ON cu.org_id = $1 AND cu.customer_id = l.customer_id
      GROUP BY cu.customer_id, cu.name, cu.city
      HAVING count(DISTINCT l.order_id) > 1
      ORDER BY orders DESC, customer LIMIT $4`,
  },
  customers_by_last_order: {
    title: "Customers by last order",
    description: "every customer with their last order date and days since, longest gap first (customers to follow up)",
    sql: `WITH ${LINES}
      SELECT cu.name AS customer, cu.city, max(l.order_date)::text AS last_order,
             (current_date - max(l.order_date))::int AS days_since_last_order
      FROM customers AS cu
      LEFT JOIN lines AS l ON l.customer_id = cu.customer_id
      WHERE cu.org_id = $1
      GROUP BY cu.customer_id, cu.name, cu.city
      ORDER BY max(l.order_date) ASC NULLS FIRST, customer LIMIT $4`,
  },
  price_changes: {
    title: "Price changes",
    description: "products sold at more than one price, or at a price other than today's list price",
    sql: `WITH ${LINES}
      SELECT p.name AS product, p.list_price::float8 AS list_price,
             count(DISTINCT l.unit_price)::int AS prices_paid,
             min(l.unit_price)::float8 AS lowest_paid, max(l.unit_price)::float8 AS highest_paid
      FROM lines AS l
      JOIN products AS p ON p.org_id = $1 AND p.product_id = l.product_id
      GROUP BY p.product_id, p.name, p.list_price
      HAVING count(DISTINCT l.unit_price) > 1 OR min(l.unit_price) <> p.list_price OR max(l.unit_price) <> p.list_price
      ORDER BY product LIMIT $4`,
  },
} satisfies Record<string, Question>;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];
