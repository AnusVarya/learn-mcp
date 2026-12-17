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
// leaves nothing behind. It leaves that transaction set to the target company.

export const DEMO_COMPANY = "demo-company";

/** Better Auth organization IDs are short strings of letters, digits, - and _. */
const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

export type SeedCounts = Record<
  "flat_sales" | "categories" | "products" | "customers" | "orders" | "order_items",
  number
>;

/** Sets the company for the rest of the caller's transaction, as forTenant does in the Worker. */
export async function setTenant(db: Pick<Client, "query">, orgId: string): Promise<void> {
  await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
}

// Row-level security (migration 0008) applies to the owner role too, and a
// transaction acts for one company at a time. So the copy goes in two steps:
//   1. as the demo company, read its rows into temporary tables, which belong
//      to this session only and have no row-level security;
//   2. as the target company, insert from those tables, matching rows by name.
// The reads also filter on the company explicitly, so the copy is the same
// even if the owner role can bypass row-level security (Neon's owner may).
const SNAPSHOT = [
  `CREATE TEMP TABLE demo_flat_sales ON COMMIT DROP AS
     SELECT row_no, order_id, order_date, customer_name, customer_email, customer_city,
            product_name, product_category, unit_price, quantity
     FROM staging.flat_sales WHERE org_id = current_setting('app.tenant_id', true)`,
  `CREATE TEMP TABLE demo_categories ON COMMIT DROP AS
     SELECT name FROM categories WHERE org_id = current_setting('app.tenant_id', true)`,
  `CREATE TEMP TABLE demo_products ON COMMIT DROP AS
     SELECT p.name, p.list_price, p.description, c.name AS category
     FROM products AS p JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = current_setting('app.tenant_id', true)`,
  `CREATE TEMP TABLE demo_customers ON COMMIT DROP AS
     SELECT name, email, city FROM customers WHERE org_id = current_setting('app.tenant_id', true)`,
  `CREATE TEMP TABLE demo_orders ON COMMIT DROP AS
     SELECT o.order_id, o.order_date, c.email AS customer_email
     FROM orders AS o JOIN customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     WHERE o.org_id = current_setting('app.tenant_id', true)`,
  `CREATE TEMP TABLE demo_order_items ON COMMIT DROP AS
     SELECT i.order_id, p.name AS product, i.quantity, i.unit_price
     FROM order_items AS i JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
     WHERE i.org_id = current_setting('app.tenant_id', true)`,
];
const SNAPSHOT_TABLES = ["demo_flat_sales", "demo_categories", "demo_products", "demo_customers", "demo_orders", "demo_order_items"];
const DROP_SNAPSHOT = `DROP TABLE IF EXISTS ${SNAPSHOT_TABLES.map((t) => `pg_temp.${t}`).join(", ")}`;

export async function copyDemoCompany(db: Pick<Client, "query">, targetOrgId: string): Promise<SeedCounts> {
  if (!ORG_ID.test(targetOrgId)) {
    throw new Error(`'${targetOrgId}' doesn't look like a company ID (letters, digits, - and _ only).`);
  }
  if (targetOrgId === DEMO_COMPANY) {
    throw new Error("The target is the demo company itself. Give your own company's ID.");
  }

  // 1. As the demo company: take a snapshot. (Dropped first, in case this
  //    transaction already copied once; ON COMMIT DROP removes them at the end.)
  //    These take no parameters, so they go as one batch: one round trip.
  await setTenant(db, DEMO_COMPANY);
  await db.query([DROP_SNAPSHOT, ...SNAPSHOT].join(";\n"));

  // 2. As the target company: insert. $1 is the target in every statement.
  await setTenant(db, targetOrgId);
  const run = async (sql: string) => (await db.query(sql, [targetOrgId])).rowCount ?? 0;

  const flat_sales = await run(`
    INSERT INTO staging.flat_sales
      (row_no, org_id, order_id, order_date, customer_name, customer_email, customer_city,
       product_name, product_category, unit_price, quantity)
    SELECT row_no, $1, order_id, order_date, customer_name, customer_email, customer_city,
           product_name, product_category, unit_price, quantity
    FROM demo_flat_sales
    ON CONFLICT (org_id, row_no) DO NOTHING`);

  const categories = await run(`
    INSERT INTO categories (org_id, name)
    SELECT $1, name FROM demo_categories ORDER BY name
    ON CONFLICT (org_id, name) DO NOTHING`);

  const products = await run(`
    INSERT INTO products (org_id, category_id, name, list_price, description)
    SELECT $1, c.category_id, d.name, d.list_price, d.description
    FROM demo_products AS d
    JOIN categories AS c ON c.org_id = $1 AND c.name = d.category
    ORDER BY d.name
    ON CONFLICT (org_id, name) DO NOTHING`);

  // Step 8: descriptions (migration 0011). A company seeded before step 8
  // already has its products, so the insert above skipped them: give them the
  // demo description, but only where they have none, so a company's own
  // wording is never overwritten. Not counted: no new rows.
  await run(`
    UPDATE products AS p SET description = d.description
    FROM demo_products AS d
    WHERE p.org_id = $1 AND p.name = d.name AND p.description IS NULL AND d.description IS NOT NULL`);

  const customers = await run(`
    INSERT INTO customers (org_id, name, email, city)
    SELECT $1, name, email, city FROM demo_customers ORDER BY name
    ON CONFLICT (org_id, email) DO NOTHING`);

  const orders = await run(`
    INSERT INTO orders (org_id, order_id, customer_id, order_date)
    SELECT $1, d.order_id, c.customer_id, d.order_date
    FROM demo_orders AS d
    JOIN customers AS c ON c.org_id = $1 AND c.email = d.customer_email
    ORDER BY d.order_id
    ON CONFLICT (org_id, order_id) DO NOTHING`);

  const order_items = await run(`
    INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
    SELECT $1, d.order_id, p.product_id, d.quantity, d.unit_price
    FROM demo_order_items AS d
    JOIN products AS p ON p.org_id = $1 AND p.name = d.product
    ORDER BY d.order_id, p.product_id
    ON CONFLICT (org_id, order_id, product_id) DO NOTHING`);

  await db.query(DROP_SNAPSHOT);
  return { flat_sales, categories, products, customers, orders, order_items };
}
