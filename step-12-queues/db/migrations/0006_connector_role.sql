-- 0006: the connector role, the least-privileged role the Worker connects as.
--
-- From step 6 the database has two roles with two jobs:
--   - the owner role (the one Neon made with the project, such as
--     neondb_owner) owns the tables and runs these migrations and the seed
--     script, from your machine, over a direct connection;
--   - stockroom_app, made here, is the only role the Worker uses (through
--     Hyperdrive). It can read the business rows and add orders, and nothing
--     else: it can't create, change, drop or truncate anything.
--
-- Why it's made here in SQL and not in the Neon console: a role made in the
-- console, the API or the CLI (by default) joins neon_superuser, which brings
-- BYPASSRLS, and a role with BYPASSRLS skips every row-level security policy
-- that this step adds later. A role made with SQL starts with no privileges,
-- so every right it has is one this file grants. test/roles.test.ts fails if
-- the role ever gains BYPASSRLS or any other power.
--
-- No password here: this file is committed, and a password must never be.
-- `npm run db:connector-password` sets it from your git-ignored .env, once
-- per branch (roles belong to a Neon branch, and a new branch copies them).
-- Until then the role can't log in.

DO $$
BEGIN
  -- Each attribute is written out, so the file says what the role can't do.
  -- IF NOT EXISTS: on a branch made from one that already ran this file the
  -- role is already there, and creating it again would fail.
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app
      LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT;
  END IF;
END
$$;

-- Nobody but the owner may create objects in the public schema. Postgres 15
-- and later already leave CREATE out for PUBLIC; saying it again costs
-- nothing and keeps older servers safe.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- USAGE lets the role look things up in a schema. It doesn't grant access
-- to any table in it.
GRANT USAGE ON SCHEMA public, staging TO stockroom_app;

-- Reading: the five normalized tables, and the one staging table the
-- compare_designs and describe_schema tools read. The 1NF and 2NF working
-- tables in staging stay unreadable, because no tool needs them.
GRANT SELECT ON categories, products, customers, orders, order_items TO stockroom_app;
GRANT SELECT ON staging.flat_sales TO stockroom_app;

-- Writing: only new orders and their lines, for the create_order tool.
-- No UPDATE, DELETE or TRUNCATE on anything, and no access at all to
-- public.schema_migrations, the migration runner's own table.
GRANT INSERT ON orders, order_items TO stockroom_app;
