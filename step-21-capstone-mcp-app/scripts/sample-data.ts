import type { Client } from "pg";

// Two made-up companies for trying the app and for the tests. They share some
// SKUs and a supplier name on purpose, with different numbers, so anything that
// crosses from one company to the other shows up.

type Sample = {
  currency: string;
  time_zone: string;
  /** name, contact email, lead time in days, payment terms */
  suppliers: [string, string, number, string][];
  /** sku, name, category, unit, reorder point, reorder quantity, on hand, supplier, unit cost */
  products: [string, string, string, string, number, number, number, string, number][];
  /** status, supplier, expected date as days from today, lines of sku and quantity */
  orders: ["draft" | "approved" | "sent", string, number, [string, number][]][];
};

export const SAMPLES: Sample[] = [
  {
    currency: "PKR",
    time_zone: "Asia/Karachi",
    suppliers: [
      ["Indus Foods", "orders@indusfoods.example", 3, "Net 30"],
      ["Margalla Packaging", "sales@margalla.example", 7, "Net 15"],
    ],
    products: [
      ["OIL-5L", "Sunflower Oil 5L", "Cooking", "bottle", 20, 48, 12, "Indus Foods", 2450],
      ["RICE-25KG", "Basmati Rice 25kg", "Staples", "bag", 10, 30, 34, "Indus Foods", 7900],
      ["SUGAR-50KG", "Sugar 50kg", "Staples", "bag", 8, 20, 5, "Indus Foods", 6800],
      ["TEA-1KG", "Black Tea 1kg", "Beverages", "pack", 15, 40, 40, "Indus Foods", 1650],
      ["CARTON-M", "Carton, medium", "Packaging", "piece", 100, 500, 260, "Margalla Packaging", 85],
    ],
    orders: [
      ["draft", "Indus Foods", 3, [["OIL-5L", 48]]],
      ["sent", "Indus Foods", -4, [["SUGAR-50KG", 20]]],
      ["approved", "Margalla Packaging", 7, [["CARTON-M", 500]]],
    ],
  },
  {
    currency: "AED",
    time_zone: "Asia/Dubai",
    suppliers: [
      ["Indus Foods", "gulf@indusfoods.example", 10, "Advance"],
      ["Creek Wholesale", "hello@creek.example", 2, "Net 7"],
    ],
    products: [
      ["OIL-5L", "Corn Oil 5L", "Cooking", "bottle", 6, 12, 30, "Indus Foods", 42],
      ["DATES-1KG", "Medjool Dates 1kg", "Snacks", "box", 25, 60, 9, "Creek Wholesale", 38.5],
      ["WATER-12", "Water, 12 pack", "Beverages", "pack", 40, 100, 75, "Creek Wholesale", 9.75],
    ],
    orders: [["draft", "Creek Wholesale", 2, [["DATES-1KG", 60]]]],
  },
];

/** Who the sample rows say made them. */
const SEEDER = "sample-data";
/** Approves and sends, so the samples don't look self-approved. */
const APPROVER = "sample-data-manager";

/**
 * Puts one sample into a company, on the owner's connection, in the caller's
 * transaction. Returns false and changes nothing if the company already has
 * products: it never overwrites or deletes.
 */
export async function seedCompany(db: Client, orgId: string, sample: Sample): Promise<boolean> {
  await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  const existing = await db.query("SELECT 1 FROM products WHERE org_id = $1 LIMIT 1", [orgId]);
  if (existing.rows.length > 0) return false;

  await db.query(
    `INSERT INTO company_settings (org_id, currency, time_zone, updated_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id) DO NOTHING`,
    [orgId, sample.currency, sample.time_zone, SEEDER],
  );

  const suppliers = new Map<string, string>();
  for (const [name, email, lead, terms] of sample.suppliers) {
    const { rows } = await db.query<{ supplier_id: string }>(
      "INSERT INTO suppliers (org_id, name, email, lead_time_days, payment_terms) VALUES ($1, $2, $3, $4, $5) RETURNING supplier_id",
      [orgId, name, email, lead, terms],
    );
    suppliers.set(name, rows[0]!.supplier_id);
  }

  const products = new Map<string, { id: string; cost: number }>();
  for (const [sku, name, category, unit, point, quantity, onHand, supplier, cost] of sample.products) {
    await db.query("INSERT INTO categories (org_id, name) VALUES ($1, $2) ON CONFLICT (org_id, lower(name)) DO NOTHING", [orgId, category]);
    const { rows } = await db.query<{ product_id: string }>(
      `INSERT INTO products (org_id, sku, name, category_id, unit, reorder_point, reorder_quantity)
       SELECT $1, $2, $3, category_id, $5, $6, $7 FROM categories WHERE org_id = $1 AND lower(name) = lower($4)
       RETURNING product_id`,
      [orgId, sku, name, category, unit, point, quantity],
    );
    const id = rows[0]!.product_id;
    products.set(sku, { id, cost });
    await db.query(
      "INSERT INTO supplier_products (org_id, supplier_id, product_id, unit_cost, preferred) VALUES ($1, $2, $3, $4, true)",
      [orgId, suppliers.get(supplier), id, cost],
    );
    await db.query(
      `INSERT INTO stock_movements (org_id, product_id, kind, quantity, reason, request_key, created_by)
       VALUES ($1, $2, 'adjustment', $3, 'Opening count', 'sample-opening', $4)`,
      [orgId, id, onHand, SEEDER],
    );
  }

  let poNumber = 0;
  for (const [status, supplier, days, lines] of sample.orders) {
    poNumber += 1;
    await db.query(
      `INSERT INTO purchase_orders (org_id, po_number, supplier_id, status, expected_date, request_key, created_by, approved_by, approved_at, sent_by, sent_at)
       VALUES ($1, $2, $3, $4, (now() AT TIME ZONE $5)::date + $6::int, $7, $8,
               CASE WHEN $4 <> 'draft' THEN $9 END, CASE WHEN $4 <> 'draft' THEN now() END,
               CASE WHEN $4 = 'sent' THEN $9 END, CASE WHEN $4 = 'sent' THEN now() END)`,
      [orgId, poNumber, suppliers.get(supplier), status, sample.time_zone, days, `sample-order-${poNumber}`, SEEDER, APPROVER],
    );
    for (const [sku, quantity] of lines) {
      const product = products.get(sku)!;
      await db.query(
        "INSERT INTO purchase_order_lines (org_id, po_number, product_id, quantity, unit_cost) VALUES ($1, $2, $3, $4, $5)",
        [orgId, poNumber, product.id, quantity, product.cost],
      );
    }
  }
  return true;
}
