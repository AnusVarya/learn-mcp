import { describe, expect, it } from "vitest";
import { DEMO_COMPANY } from "../scripts/seed-demo";
import { type Db, forTenant } from "../src/db/client";

// The sheet belongs to the demo company; row-level security shows it only to
// a transaction acting for that company.
const readOnly = <T>(work: (db: Db) => Promise<T>) => forTenant({ orgId: DEMO_COMPANY, database: "HYPERDRIVE" }, work);

// Migration 0001 loads the demo company's spreadsheet as it is. Later steps
// (normalizing it, compare_designs) rely on what's in it, so check that here.

describe("staging.flat_sales", () => {
  it("holds a year of the demo company's sales, one row per order line", async () => {
    const summary = await readOnly(async (db) => {
      const { rows } = await db.query<{ rows: number; orders: number; first: string; last: string; companies: string[] }>(`
        SELECT count(*)::int AS rows, count(DISTINCT order_id)::int AS orders,
               min(order_date)::text AS first, max(order_date)::text AS last,
               array_agg(DISTINCT org_id) AS companies
        FROM staging.flat_sales`);
      return rows[0];
    });
    expect(summary).toEqual({ rows: 383, orders: 175, first: "2025-12-01", last: "2026-11-30", companies: ["demo-company"] });
  });

  it("gives Gulshan Mart two cities (the update anomaly already in the sheet)", async () => {
    const cities = await readOnly(async (db) => {
      const { rows } = await db.query<{ city: string; rows: number }>(`
        SELECT customer_city AS city, count(*)::int AS rows FROM staging.flat_sales
        WHERE customer_email = 'orders@gulshanmart.pk' GROUP BY 1 ORDER BY 1`);
      return rows;
    });
    expect(cities).toEqual([
      { city: "Hyderabad", rows: 18 },
      { city: "Karachi", rows: 31 },
    ]);
  });

  it("has four rows with several products in one cell", async () => {
    const orders = await readOnly(async (db) => {
      const { rows } = await db.query<{ order_id: string }>(
        "SELECT order_id FROM staging.flat_sales WHERE product_name LIKE '%,%' ORDER BY order_id",
      );
      return rows.map((r) => r.order_id);
    });
    expect(orders).toEqual(["SO-10052", "SO-10057", "SO-10142", "SO-10155"]);
  });

  it("has a customer and a product that live on one order only (for the delete anomaly)", async () => {
    const onlyOrder = await readOnly(async (db) => {
      const { rows } = await db.query<{ quetta: string[]; saffron: string[] }>(`
        SELECT array_agg(DISTINCT order_id) FILTER (WHERE customer_email = 'sales@quettafresh.pk') AS quetta,
               array_agg(DISTINCT order_id) FILTER (WHERE product_name LIKE '%Saffron%') AS saffron
        FROM staging.flat_sales`);
      return rows[0];
    });
    expect(onlyOrder).toEqual({ quetta: ["SO-10049"], saffron: ["SO-10049"] });
  });
});
