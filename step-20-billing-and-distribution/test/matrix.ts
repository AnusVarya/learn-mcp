import type { Client } from "pg";
import { copyDemoCompany } from "../scripts/seed-demo";
import type { Db } from "../src/db/client";
import { asOwnerFor, inRolledBackTransaction, sqlErrorCode } from "./pg";

// Shared by the data matrix (lesson 19.12), the planted-bug tests and the
// query check: two companies with the same sample data, A and B, plus a
// customer and an order that only B has, so anything of B's that reaches A
// is easy to spot.

/**
 * Every table with an org_id column: the business tables (migration 0008 puts
 * row-level security on each) and, from step 7, the tenants catalog (0009)
 * and each company's settings (0010), which have the same guard, and from
 * step 8 the policy documents and their passages (0011), from step 10
 * each company's playbook (0013), and from step 12 bulk imports and their
 * row results (0014), and from step 13 yearly sales reports (0015), and from
 * step 15 the events outbox (0017).
 */
export const BUSINESS_TABLES = [
  "public.categories",
  "public.products",
  "public.customers",
  "public.orders",
  "public.order_items",
  "staging.flat_sales",
  "staging.sales_1nf",
  "staging.orders_2nf",
  "staging.products_2nf",
  "staging.order_lines_2nf",
  "public.tenants",
  "public.tenant_settings",
  "public.policy_documents",
  "public.policy_passages",
  "public.tenant_playbook",
  "public.imports",
  "public.import_rows",
  "public.sales_reports",
  "public.events",
  // Step 16: the audit log of tool calls (0018).
  "public.audit_log",
  // Step 20: plans and billing (0019).
  "public.company_billing",
  "public.checkout_sessions",
  "public.stripe_events",
] as const;

export const B_ONLY = { name: "B Only Traders", email: "b-only@example.pk", city: "Sukkur", orderId: "SO-20001" };

export type Companies = { a: string; b: string; bOnlyCustomerId: string };

/** Makes companies A and B for one test file (names unique to this run), as the owner. */
export async function twoCompanies(label: string): Promise<Companies> {
  const id = crypto.randomUUID().slice(0, 8);
  const a = `${label}-a-${id}`;
  const b = `${label}-b-${id}`;
  // Each copy is its own transaction on its own connection, so both run at once.
  await Promise.all([asOwnerFor(a, (db) => copyDemoCompany(db, a)), asOwnerFor(b, (db) => copyDemoCompany(db, b))]);
  const bOnlyCustomerId = await asOwnerFor(b, async (db) => {
    const { rows } = await db.query<{ customer_id: string }>(
      "INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, $4) RETURNING customer_id::text",
      [b, B_ONLY.name, B_ONLY.email, B_ONLY.city],
    );
    const customerId = rows[0]!.customer_id;
    await db.query("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, '2026-11-15')", [
      b,
      B_ONLY.orderId,
      customerId,
    ]);
    await db.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, $2, product_id, 3, list_price FROM products WHERE org_id = $1 AND name = 'Saffron 1g'`,
      [b, B_ONLY.orderId],
    );
    return customerId;
  });
  return { a, b, bOnlyCustomerId };
}

export type TableProbe = { table: string; readable: boolean; own: number; others: number };

/**
 * What the current transaction can see of each business table: its own
 * company's rows, and anyone else's. A table it may not read at all is a pass
 * too (no grant, so nothing to leak).
 */
export async function probeTables(db: Client, ownCompany: string): Promise<TableProbe[]> {
  const probes: TableProbe[] = [];
  for (const table of BUSINESS_TABLES) {
    if ((await sqlErrorCode(db, `SELECT 1 FROM ${table} LIMIT 1`)) !== null) {
      probes.push({ table, readable: false, own: 0, others: 0 });
      continue;
    }
    const { rows } = await db.query<{ own: number; others: number }>(
      `SELECT count(*) FILTER (WHERE org_id = $1)::int AS own, count(*) FILTER (WHERE org_id <> $1)::int AS others FROM ${table}`,
      [ownCompany],
    );
    probes.push({ table, readable: true, own: rows[0]?.own ?? 0, others: rows[0]?.others ?? 0 });
  }
  return probes;
}

/**
 * Tries to write an order for another company while acting for this one.
 * Returns the SQLSTATE it was refused with, or null if the write went
 * through (a leak). Undone either way.
 */
export function writeForOtherCompany(db: Client, otherCompany: string, otherCustomerId: string): Promise<string | null> {
  return sqlErrorCode(
    db,
    "INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, 'SO-LEAK', $2, '2026-12-01')",
    [otherCompany, otherCustomerId],
  );
}

/** The org_id filter every tool query should have; the planted third bug drops it. */
export const ORDER_COUNT_SQL = "SELECT count(*)::int AS n FROM orders WHERE org_id = $1";
export const ORDER_COUNT_SQL_WITHOUT_ORG_FILTER = "SELECT count(*)::int AS n FROM orders";

export const countOrders = async (db: Db, sql: string, orgId: string) =>
  (await db.query<{ n: number }>(sql, sql.includes("$1") ? [orgId] : [])).rows[0]?.n;

/**
 * Runs `work` as the owner with row-level security out of the way, in a
 * transaction that is always rolled back: the view a query would have if it
 * relied on its own WHERE clause alone. Neon's owner role usually has
 * BYPASSRLS already; if it doesn't (a local Postgres, say), FORCE is lifted
 * for the length of the transaction, so the owner, who owns the tables, skips
 * the policies. That's a schema change, so it briefly locks the tables; it's
 * rolled back with everything else.
 */
export function withoutRowLevelSecurity<T>(work: (db: Client) => Promise<T>): Promise<T> {
  return inRolledBackTransaction(async (db) => {
    const { rows } = await db.query<{ bypass: boolean }>(
      "SELECT rolbypassrls OR rolsuper AS bypass FROM pg_roles WHERE rolname = current_user",
    );
    if (!rows[0]?.bypass) {
      for (const table of BUSINESS_TABLES) await db.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
    }
    return work(db);
  });
}

/**
 * Runs `work` as the connector role inside an owner transaction that is
 * always rolled back, so a test can change a policy (plant a bug) and see
 * what the connector could then do. The owner made the role (migration 0006),
 * so it may lend itself membership for this transaction only.
 */
export function asConnectorAfter<T>(plant: (owner: Client) => Promise<void>, work: (db: Client) => Promise<T>): Promise<T> {
  return inRolledBackTransaction(async (db) => {
    await db.query("SAVEPOINT lend");
    try {
      await db.query("GRANT stockroom_app TO CURRENT_USER");
      await db.query("RELEASE SAVEPOINT lend");
    } catch {
      // Already a member (for example a superuser on a local Postgres): fine.
      await db.query("ROLLBACK TO SAVEPOINT lend");
    }
    await plant(db);
    await db.query("SET LOCAL ROLE stockroom_app");
    return work(db);
  });
}
