-- 0001: the connector role, the least-privileged role the Worker connects as.
--
-- The database has two roles with two jobs:
--   - the owner role (the one Neon made with the project, such as
--     neondb_owner) owns the tables and runs these migrations, from your
--     machine, over a direct connection;
--   - stockroom_app, made here, is the only role the Worker uses (through
--     Hyperdrive). Each later migration grants it exactly what it needs.
--
-- Why it's made here in SQL and not in the Neon console: a role made in the
-- console, the API or the CLI joins neon_superuser, which brings BYPASSRLS,
-- and a role with BYPASSRLS skips every row-level security policy.
--
-- No password here: this file is committed. `npm run db:connector-password`
-- sets it from your git-ignored .env. Until then the role can't log in.

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app
      LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT;
  END IF;
END
$$;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO stockroom_app;

-- Two defaults for everything this owner role makes from now on. TRUNCATE skips
-- row-level security, so no new table grants it; and a new function isn't
-- executable by every role just because it exists.
DO $$
BEGIN
  EXECUTE format('ALTER DEFAULT PRIVILEGES REVOKE TRUNCATE ON TABLES FROM %I', current_user);
END
$$;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
