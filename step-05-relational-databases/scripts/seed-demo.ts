import type { Client } from "pg";

// Copies the demo company's sample data into another company, so a real
// signed-in account (whose company has its own org_id) has data to ask about.
// Used by scripts/seed.ts (npm run db:seed) and by the tests.
//
// It copies the sheet (staging.flat_sales, for compare_designs) and the five
// normalized tables. The copy gets new generated IDs, so rows are matched by
// what stays the same across companies: category and product names, customer
// emails and order numbers. Every insert skips rows that are already there
// (ON CONFLICT DO NOTHING), so running it twice changes nothing.
//
// It must run inside a transaction the caller opens, so a failure halfway
// leaves nothing behind.

export const DEMO_COMPANY = "demo-company";

/** Better Auth organization IDs are short strings of letters, digits, - and _. */
const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

export type SeedCounts = Record<
  "flat_sales" | "categories" | "products" | "customers" | "orders" | "order_items",
  number
>;

export async function copyDemoCompany(db: Pick<Client, "query">, targetOrgId: string): Promise<SeedCounts> {
  if (!ORG_ID.test(targetOrgId)) {
    throw new Error(`'${targetOrgId}' doesn't look like a company ID (letters, digits, - and _ only).`);
  }
  if (targetOrgId === DEMO_COMPANY) {
    throw new Error("The target is the demo company itself. Give your own company's ID.");
  }
  // $1 is the demo company, $2 the company receiving the copy, in every statement.
  const params = [DEMO_COMPANY, targetOrgId];
  const run = async (sql: string) => (await db.query(sql, params)).rowCount ?? 0;

  const flat_sales = await run(`
    INSERT INTO staging.flat_sales
      (row_no, org_id, order_id, order_date, customer_name, customer_email, customer_city,
       product_name, product_category, unit_price, quantity)
    SELECT row_no, $2, order_id, order_date, customer_name, customer_email, customer_city,
           product_name, product_category, unit_price, quantity
    FROM staging.flat_sales WHERE org_id = $1
    ON CONFLICT (org_id, row_no) DO NOTHING`);

  const categories = await run(`
    INSERT INTO categories (org_id, name)
    SELECT $2, name FROM categories WHERE org_id = $1 ORDER BY name
    ON CONFLICT (org_id, name) DO NOTHING`);

  const products = await run(`
    INSERT INTO products (org_id, category_id, name, list_price)
    SELECT $2, target_category.category_id, p.name, p.list_price
    FROM products AS p
    JOIN categories AS demo_category ON demo_category.org_id = p.org_id AND demo_category.category_id = p.category_id
    JOIN categories AS target_category ON target_category.org_id = $2 AND target_category.name = demo_category.name
    WHERE p.org_id = $1
    ORDER BY p.name
    ON CONFLICT (org_id, name) DO NOTHING`);

  const customers = await run(`
    INSERT INTO customers (org_id, name, email, city)
    SELECT $2, name, email, city FROM customers WHERE org_id = $1 ORDER BY name
    ON CONFLICT (org_id, email) DO NOTHING`);

  const orders = await run(`
    INSERT INTO orders (org_id, order_id, customer_id, order_date)
    SELECT $2, o.order_id, target_customer.customer_id, o.order_date
    FROM orders AS o
    JOIN customers AS demo_customer ON demo_customer.org_id = o.org_id AND demo_customer.customer_id = o.customer_id
    JOIN customers AS target_customer ON target_customer.org_id = $2 AND target_customer.email = demo_customer.email
    WHERE o.org_id = $1
    ORDER BY o.order_id
    ON CONFLICT (org_id, order_id) DO NOTHING`);

  const order_items = await run(`
    INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
    SELECT $2, i.order_id, target_product.product_id, i.quantity, i.unit_price
    FROM order_items AS i
    JOIN products AS demo_product ON demo_product.org_id = i.org_id AND demo_product.product_id = i.product_id
    JOIN products AS target_product ON target_product.org_id = $2 AND target_product.name = demo_product.name
    WHERE i.org_id = $1
    ORDER BY i.order_id, target_product.product_id
    ON CONFLICT (org_id, order_id, product_id) DO NOTHING`);

  return { flat_sales, categories, products, customers, orders, order_items };
}
