import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { copyDemoCompany, DEMO_COMPANY } from "../scripts/seed-demo";
import { inRolledBackTransaction, setTenant, sqlErrorCode } from "./pg";

// Migrations 0003 to 0005 take the flat sheet through 1NF, 2NF and 3NF.
// These check that each step kept every fact and lost none, that the final
// tables enforce their rules, and that the seed copies the demo company.
//
// They check the migrations, not the tools, so they read as the owner role:
// the connector role the Worker uses can't see the 1NF and 2NF working tables
// (migration 0006), and shouldn't. Nothing here writes, and the transaction
// is rolled back anyway. Row-level security applies to the owner too, so it
// acts for the demo company, whose data these are.
const asOwner = <T>(work: (db: Client) => Promise<T>) =>
  inRolledBackTransaction(async (db) => {
    await setTenant(db, DEMO_COMPANY);
    return work(db);
  });

const count = (table: string) =>
  asOwner(async (db) => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [DEMO_COMPANY])).rows[0]?.n);

describe("normalizing the sheet", () => {
  it("1NF splits the four list rows: 383 sheet rows become 390 order lines", async () => {
    expect(await count("staging.flat_sales")).toBe(383);
    expect(await count("staging.sales_1nf")).toBe(390);
  });

  it("2NF and 3NF keep every order, product and line", async () => {
    const counts = await asOwner(async (db) => {
      const { rows } = await db.query<Record<string, number>>(
        `SELECT
           (SELECT count(*)::int FROM staging.orders_2nf      WHERE org_id = $1) AS orders_2nf,
           (SELECT count(*)::int FROM staging.products_2nf    WHERE org_id = $1) AS products_2nf,
           (SELECT count(*)::int FROM staging.order_lines_2nf WHERE org_id = $1) AS order_lines_2nf,
           (SELECT count(*)::int FROM categories  WHERE org_id = $1) AS categories,
           (SELECT count(*)::int FROM products    WHERE org_id = $1) AS products,
           (SELECT count(*)::int FROM customers   WHERE org_id = $1) AS customers,
           (SELECT count(*)::int FROM orders      WHERE org_id = $1) AS orders,
           (SELECT count(*)::int FROM order_items WHERE org_id = $1) AS order_items`,
        [DEMO_COMPANY],
      );
      return rows[0];
    });
    expect(counts).toEqual({
      orders_2nf: 175, products_2nf: 18, order_lines_2nf: 390,
      categories: 6, products: 18, customers: 11, orders: 175, order_items: 390,
    });
  });

  it("gives the same total revenue in 1NF and in the normalized tables", async () => {
    const totals = await asOwner(async (db) => {
      const { rows } = await db.query<{ first_nf: string; normalized: string }>(
        `SELECT
           (SELECT sum(quantity * unit_price)::text FROM staging.sales_1nf WHERE org_id = $1) AS first_nf,
           (SELECT sum(quantity * unit_price)::text FROM order_items      WHERE org_id = $1) AS normalized`,
        [DEMO_COMPANY],
      );
      return rows[0];
    });
    expect(totals).toEqual({ first_nf: "3960040.00", normalized: "3960040.00" });
  });

  it("stores Gulshan Mart once, with the city from its latest order", async () => {
    const gulshan = await asOwner(async (db) => {
      const { rows } = await db.query<{ city: string; orders: number }>(
        `SELECT c.city, count(o.order_id)::int AS orders
         FROM customers c JOIN orders o ON o.org_id = c.org_id AND o.customer_id = c.customer_id
         WHERE c.org_id = $1 AND c.email = 'orders@gulshanmart.pk'
         GROUP BY c.city`,
        [DEMO_COMPANY],
      );
      return rows;
    });
    expect(gulshan).toEqual([{ city: "Hyderabad", orders: 24 }]);
  });

  it("keeps the price each order paid, apart from today's list price", async () => {
    const oil = await asOwner(async (db) => {
      const { rows } = await db.query<{ list_price: string; unit_price: string; lines: number }>(
        `SELECT p.list_price::text, i.unit_price::text, count(*)::int AS lines
         FROM products p JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
         WHERE p.org_id = $1 AND p.name = 'Sunflower Oil 5L'
         GROUP BY p.list_price, i.unit_price ORDER BY i.unit_price`,
        [DEMO_COMPANY],
      );
      return rows;
    });
    expect(oil).toEqual([
      { list_price: "3150.00", unit_price: "2950.00", lines: 14 },
      { list_price: "3150.00", unit_price: "3150.00", lines: 7 },
    ]);
  });
});

describe("the 3NF tables enforce their rules", () => {
  it("refuses rows that point across companies, break a CHECK or repeat a UNIQUE value", async () => {
    await inRolledBackTransaction(async (db) => {
      await setTenant(db, DEMO_COMPANY);
      const { rows } = await db.query<{ customer_id: string }>(
        "SELECT customer_id FROM customers WHERE org_id = $1 AND email = 'orders@gulshanmart.pk'",
        [DEMO_COMPANY],
      );
      const demoCustomer = rows[0]?.customer_id;

      // Another company's order can't point at the demo company's customer:
      // (other-company, that customer_id) isn't a customer. 23503: foreign key.
      // (Acting as other-company, so row-level security allows the row itself.)
      await setTenant(db, "other-company");
      expect(
        await sqlErrorCode(db, "INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ('other-company', 'SO-1', $1, '2026-12-01')", [demoCustomer]),
      ).toBe("23503");
      await setTenant(db, DEMO_COMPANY);

      // A line must sell at least one unit. 23514: check constraint.
      expect(
        await sqlErrorCode(db, `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
                                SELECT $1, 'SO-10001', product_id, 0, 100 FROM products WHERE org_id = $1 AND name = 'Saffron 1g'`, [DEMO_COMPANY]),
      ).toBe("23514");

      // One customer per email per company. 23505: unique violation.
      expect(
        await sqlErrorCode(db, "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Gulshan Mart 2', 'orders@gulshanmart.pk', 'Karachi')", [DEMO_COMPANY]),
      ).toBe("23505");

      // Emails are stored in lowercase, so a capitalised copy can't sneak in.
      expect(
        await sqlErrorCode(db, "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Gulshan Mart', 'Orders@GulshanMart.pk', 'Karachi')", [DEMO_COMPANY]),
      ).toBe("23514");

      // The delete anomaly can't happen: a customer with orders can't be deleted.
      expect(await sqlErrorCode(db, "DELETE FROM customers WHERE org_id = $1 AND email = 'sales@quettafresh.pk'", [DEMO_COMPANY])).toBe("23503");

      // The insert anomaly is gone too: a product can exist before anyone orders it.
      expect(
        await sqlErrorCode(db, `INSERT INTO products (org_id, category_id, name, list_price)
                                SELECT $1, category_id, 'Green Tea 200g', 780 FROM categories WHERE org_id = $1 AND name = 'Beverages'`, [DEMO_COMPANY]),
      ).toBeNull();

      // The same email in another company is a different customer, and allowed.
      await setTenant(db, "other-company");
      expect(
        await sqlErrorCode(db, "INSERT INTO customers (org_id, name, email, city) VALUES ('other-company', 'Gulshan Mart', 'orders@gulshanmart.pk', 'Hyderabad')"),
      ).toBeNull();
    });
  });
});

describe("db:seed", () => {
  it("copies the demo company into another company once, and the copy adds up the same", async () => {
    await inRolledBackTransaction(async (db) => {
      const first = await copyDemoCompany(db, "org-seed-test");
      expect(first).toEqual({ flat_sales: 383, categories: 6, products: 18, customers: 11, orders: 175, order_items: 390 });

      // Running it again finds everything already there.
      const second = await copyDemoCompany(db, "org-seed-test");
      expect(second).toEqual({ flat_sales: 0, categories: 0, products: 0, customers: 0, orders: 0, order_items: 0 });

      const { rows } = await db.query<{ revenue: string }>(
        "SELECT sum(quantity * unit_price)::text AS revenue FROM order_items WHERE org_id = 'org-seed-test'",
      );
      expect(rows[0]?.revenue).toBe("3960040.00");
    });
  });

  it("refuses the demo company itself and IDs that aren't company IDs", async () => {
    await inRolledBackTransaction(async (db) => {
      await expect(copyDemoCompany(db, DEMO_COMPANY)).rejects.toThrow("demo company itself");
      await expect(copyDemoCompany(db, "x'; DROP TABLE orders; --")).rejects.toThrow("doesn't look like a company ID");
    });
  });
});
