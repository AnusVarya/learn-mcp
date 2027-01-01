import { afterEach, describe, expect, it, vi } from "vitest";
import { logSafely, safeErrorFields } from "../src/db/safe-error";
import { databaseFailed } from "../src/tools/errors";
import { inRolledBackTransaction, setTenant, sqlErrorCode } from "./pg";

// What row-level security doesn't cover by itself (book lesson 19.10), and
// that every business table really has it. Run as the owner, which can read
// the catalog; nothing here is kept.

/** Every table that holds a company's rows. A new one goes here. */
const BUSINESS_TABLES = [
  "public.audit_log",
  "public.categories",
  "public.checkout_sessions",
  "public.company_billing",
  "public.company_settings",
  "public.products",
  "public.purchase_order_lines",
  "public.purchase_order_reminders",
  "public.purchase_orders",
  "public.stock_movements",
  "public.stripe_events",
  "public.supplier_products",
  "public.suppliers",
];
const POLICY = "(org_id = current_setting('app.tenant_id'::text, true))";

describe("row-level security covers every business table", () => {
  it("every table with an org_id column has it enabled and forced, with the one tenant policy", async () => {
    const tables = await inRolledBackTransaction(async (db) => {
      const { rows } = await db.query<{
        table_name: string;
        enabled: boolean;
        forced: boolean;
        policies: Array<{ name: string; roles: string[]; cmd: string; qual: string | null; with_check: string | null }> | null;
      }>(
        `SELECT n.nspname || '.' || c.relname AS table_name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
                (SELECT json_agg(json_build_object('name', p.policyname, 'roles', p.roles, 'cmd', p.cmd,
                                                   'qual', p.qual, 'with_check', p.with_check))
                 FROM pg_policies AS p WHERE p.schemaname = n.nspname AND p.tablename = c.relname) AS policies
         FROM pg_class AS c
         JOIN pg_namespace AS n ON n.oid = c.relnamespace
         WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('public', 'staging')
           AND EXISTS (SELECT 1 FROM pg_attribute AS a WHERE a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped)
         ORDER BY 1`,
      );
      return rows;
    });
    // A new table with an org_id column fails this until it gets the policy.
    expect(tables.map((t) => t.table_name).sort()).toEqual([...BUSINESS_TABLES].sort());
    for (const t of tables) {
      expect(t, t.table_name).toMatchObject({ enabled: true, forced: true });
      // One table has a second, read-only policy, so the Stripe webhook can find
      // a session's company before any company is set (migration 0007).
      const lookup =
        t.table_name === "public.checkout_sessions"
          ? [{ name: "stripe_lookup", roles: ["stockroom_app"], cmd: "SELECT", qual: expect.stringMatching(/app\.stripe_session_id.*app\.stripe_subscription_id/s), with_check: null }]
          : [];
      expect(t.policies?.toSorted((x, y) => x.name.localeCompare(y.name)), t.table_name).toEqual([
        ...lookup,
        { name: "tenant_isolation", roles: ["public"], cmd: "ALL", qual: POLICY, with_check: POLICY },
      ]);
    }
  });
});

describe("what row-level security doesn't cover (lesson 19.10)", () => {
  it("neither role may TRUNCATE a business table (TRUNCATE skips the policies)", async () => {
    const holders = await inRolledBackTransaction(async (db) => {
      const { rows } = await db.query<{ role: string; table_name: string }>(
        `SELECT r.role, t.table_name FROM unnest($1::text[]) AS t(table_name)
         CROSS JOIN (VALUES (current_user::text), ('stockroom_app')) AS r(role)
         WHERE has_table_privilege(r.role, t.table_name, 'TRUNCATE')`,
        [[...BUSINESS_TABLES]],
      );
      return rows;
    });
    // (A superuser keeps every right whatever is revoked; Neon's owner isn't one.)
    expect(holders).toEqual([]);
    const ownerTries = await inRolledBackTransaction((db) => sqlErrorCode(db, "TRUNCATE public.company_settings"));
    expect(ownerTries).toBe("42501");
  });

  it("the connector can't reach a SECURITY DEFINER function, a non-invoker view or a materialized view", async () => {
    const reachable = await inRolledBackTransaction(async (db) => {
      const functions = await db.query<{ name: string }>(
        `SELECT p.oid::regprocedure::text AS name
         FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
         WHERE p.prosecdef
           AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND has_schema_privilege('stockroom_app', n.oid, 'USAGE')
           AND has_function_privilege('stockroom_app', p.oid, 'EXECUTE')`,
      );
      // A view reads its tables as the view's owner unless it's security_invoker,
      // and a materialized view is a stored copy with no row-level security at all.
      const views = await db.query<{ name: string }>(
        `SELECT n.nspname || '.' || c.relname AS name
         FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
         WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND has_schema_privilege('stockroom_app', n.oid, 'USAGE')
           AND has_table_privilege('stockroom_app', c.oid, 'SELECT')
           AND (c.relkind = 'm'
                OR (c.relkind = 'v' AND NOT coalesce(c.reloptions @> ARRAY['security_invoker=true'], false)))`,
      );
      return [...functions.rows, ...views.rows].map((r) => r.name);
    });
    expect(reachable).toEqual([]);
  });

  it("new functions aren't executable by every role by default", async () => {
    const publicCanRun = await inRolledBackTransaction(async (db) => {
      await db.query("CREATE FUNCTION public.hardening_probe() RETURNS int LANGUAGE sql AS 'SELECT 1'");
      return (
        await db.query<{ can: boolean }>("SELECT has_function_privilege('stockroom_app', 'public.hardening_probe()', 'EXECUTE') AS can")
      ).rows[0]?.can;
    });
    expect(publicCanRun).toBe(false);
  });
});

describe("rows stay out of logs and errors", () => {
  afterEach(() => vi.restoreAllMocks());

  it("logs a database error's kind and place, never the row values in it", async () => {
    // A real error whose detail names the row: a duplicate key.
    const error = await inRolledBackTransaction(async (db) => {
      await setTenant(db, "secret@shop.pk");
      await db.query("INSERT INTO company_settings (org_id, currency, time_zone, updated_by) VALUES ('secret@shop.pk', 'PKR', 'Asia/Karachi', 'u')");
      return db.query("INSERT INTO company_settings (org_id, currency, time_zone, updated_by) VALUES ('secret@shop.pk', 'PKR', 'Asia/Karachi', 'u')")
        .catch((e: unknown) => e);
    });
    // Postgres itself puts the values in the error...
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).toContain("secret@shop.pk");
    // ...and the safe fields leave them out but keep what's needed to debug.
    const fields = safeErrorFields(error);
    expect(JSON.stringify(fields)).not.toContain("secret@shop.pk");
    expect(fields).toMatchObject({ kind: "postgres", code: "23505", table: "company_settings" });

    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    logSafely("update_company_settings failed", error);
    const result = databaseFailed("update_company_settings", error, "Try again.");
    const everything = JSON.stringify([logged.mock.calls, result]);
    expect(everything).not.toContain("secret@shop.pk");
  });
});
