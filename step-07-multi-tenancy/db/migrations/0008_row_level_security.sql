-- 0008: row-level security on every business table (book lessons 19.8 to 19.10).
--
-- Until now, keeping each company to its own rows depended on every query
-- remembering `WHERE org_id = $1`. From here the database enforces it too:
-- a query sees, and may write, only the rows of the company set for its
-- transaction with set_config('app.tenant_id', <company>, true). The Worker
-- sets it in one place, forTenant() in src/db/client.ts, from the verified
-- token. The org_id filters stay in the queries as well: two guards, and
-- test/query-check.test.ts makes sure the first one is never dropped.
--
-- For each table:
--   ENABLE ROW LEVEL SECURITY   turns the policies on;
--   FORCE ROW LEVEL SECURITY    applies them to the table's owner as well, so
--                               no role we connect as skips them by accident
--                               (only a role with BYPASSRLS or a superuser
--                               still does, and the Worker's role is neither);
--   one policy, for every role  (TO PUBLIC, not only stockroom_app), so the
--                               owner's scripts are held to it too, and set
--                               the company the same way (scripts/seed-demo.ts).
--
-- USING decides which rows a query can see, update or delete; WITH CHECK which
-- rows it may write. Both are the same test. current_setting(..., true)
-- returns NULL when no company is set, and `org_id = NULL` is never true, so a
-- query that forgot to set the company sees nothing and can write nothing:
-- the policy fails closed.
--
-- Data migrations after this one run as the owner and are held to the same
-- policies: one that changes business rows must set app.tenant_id for each
-- company it touches.

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.categories', 'public.products', 'public.customers', 'public.orders', 'public.order_items',
    'staging.flat_sales', 'staging.sales_1nf', 'staging.orders_2nf', 'staging.products_2nf', 'staging.order_lines_2nf'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s AS PERMISSIVE FOR ALL TO PUBLIC '
      'USING (org_id = current_setting(''app.tenant_id'', true)) '
      'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t
    );
  END LOOP;
END
$$;

-- TRUNCATE empties a table without looking at a single row, so row-level
-- security never applies to it: whoever may truncate orders deletes every
-- company's orders. The connector role never had it (0006); take it from the
-- owner too, now and for tables it creates later. (A superuser keeps every
-- right regardless; on Neon the owner isn't one.)
DO $$
BEGIN
  EXECUTE format('REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public, staging FROM PUBLIC, %I', current_user);
  EXECUTE format('ALTER DEFAULT PRIVILEGES REVOKE TRUNCATE ON TABLES FROM %I', current_user);
END
$$;

-- A function marked SECURITY DEFINER runs with its owner's rights, and a
-- view that isn't security_invoker reads its tables as the view's owner:
-- either could hand the connector rows its own role can't see. There are
-- none today. Postgres lets every role (PUBLIC) execute a new function by
-- default; stop that, so one added later is out of the connector's reach
-- unless it's granted on purpose. test/hardening.test.ts checks all three
-- (functions, views, materialized views) on every run.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
