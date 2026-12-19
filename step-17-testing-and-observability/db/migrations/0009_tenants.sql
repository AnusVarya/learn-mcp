-- The tenants catalog (step 7, TENANCY.md): which tier each company is on,
-- and which database holds its business data. The tenant router
-- (src/tenant/router.ts) reads it once per request, from the shared
-- database.
--
-- A company with no row is on the shared tier. A dedicated company needs a
-- row written by an operator (npm run tenant:place), with the reason from its
-- contract: the book's rule is to move a company out of the shared tables only
-- for a reason you can write down (lesson 19.7).
--
-- Like every migration, this runs in every tenant database, so a dedicated
-- database has an (empty, unused) tenants table too. Only the shared one's is
-- read.

CREATE TABLE public.tenants (
  org_id           text PRIMARY KEY CHECK (length(org_id) > 0),
  tier             text NOT NULL CHECK (tier IN ('shared', 'dedicated')),
  -- A Hyperdrive binding name, such as HYPERDRIVE_ENTERPRISE. The Worker also
  -- checks it against its own allowlist (src/tenant/databases.ts).
  database_binding text NOT NULL CHECK (database_binding ~ '^[A-Z][A-Z0-9_]{0,62}$'),
  reason           text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  -- Shared means the shared database, and dedicated means any other one.
  CONSTRAINT tenants_tier_matches_database CHECK ((tier = 'shared') = (database_binding = 'HYPERDRIVE')),
  -- Dedicated only with a written reason.
  CONSTRAINT tenants_dedicated_needs_reason CHECK (tier = 'shared' OR length(btrim(coalesce(reason, ''))) > 0)
);

-- The same guard as every business table (migration 0008): forced, so it
-- binds the owner too, and the company set per transaction. The router reads
-- a company's row with that company set, so it can see that row only.
ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.tenants AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The Worker only reads it. Placing a company is an operator's job, as the owner.
GRANT SELECT ON public.tenants TO stockroom_app;
