-- 0014: bulk order imports (step 12).
--
-- bulk_import_orders records an import here, then puts its rows on a Cloudflare
-- Queue (learn-mcp-step-12-order-imports) and answers straight away. The
-- Worker's queue consumer creates the orders later, in the background, and
-- records what happened to every row. get_import_status reads both tables.
--
-- Two tables, both scoped to the company like every business table:
--   - imports:     one row per import: who started it, how many rows and
--                  orders it has, and where it stands.
--   - import_rows: one row per CSV row once the consumer has dealt with it:
--                  created (with its order number) or failed (with a reason).
--
-- Queues deliver at least once, so the consumer may see the same message
-- twice. import_rows' primary key (company, import, row number) is what makes
-- a repeat harmless: a row that already has a result is never written again,
-- and its order is never created again.
--
-- Progress is counted from import_rows (count(*)), never kept in a counter on
-- imports that each message adds to: a redelivered message would add twice.

CREATE TABLE public.imports (
  org_id         text NOT NULL CHECK (length(org_id) > 0),
  import_id      uuid NOT NULL,
  -- The user who started it: the consumer re-checks this person's membership
  -- and role before every write, and get_import_status shows them only their own.
  created_by     text NOT NULL CHECK (length(created_by) > 0),
  -- queued:  waiting for the consumer.
  -- running: the consumer has started on it.
  -- done:    every row has a result in import_rows.
  -- refused: the person who started it was removed or lost the admin role
  --          before it finished; the remaining rows were not written.
  -- failed:  it couldn't be queued, so nothing was written.
  status         text NOT NULL DEFAULT 'queued'
                 CHECK (status IN ('queued', 'running', 'done', 'refused', 'failed')),
  -- The tool's limits, kept here as the database's backstop.
  total_rows     integer NOT NULL CHECK (total_rows BETWEEN 1 AND 1000),
  total_orders   integer NOT NULL,
  message_count  integer NOT NULL,
  -- Why it was refused or failed, worded for the user.
  status_reason  text CHECK (length(status_reason) <= 500),
  created_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  PRIMARY KEY (org_id, import_id),
  CHECK (total_orders BETWEEN 1 AND total_rows),
  CHECK (message_count BETWEEN 1 AND total_rows),
  CHECK ((status IN ('refused', 'failed')) = (status_reason IS NOT NULL))
);

-- get_import_status lists a person's latest imports.
CREATE INDEX imports_by_creator ON public.imports (org_id, created_by, created_at DESC);

CREATE TABLE public.import_rows (
  org_id      text NOT NULL,
  import_id   uuid NOT NULL,
  -- The row's place in the CSV: 1 is the first row after the header.
  row_number  integer NOT NULL CHECK (row_number BETWEEN 1 AND 1000),
  outcome     text NOT NULL CHECK (outcome IN ('created', 'failed')),
  -- The order this row became part of (several rows can share one order).
  order_id    text,
  -- Why the row failed, worded for the user.
  reason      text CHECK (length(reason) <= 500),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES public.imports (org_id, import_id),
  FOREIGN KEY (org_id, order_id) REFERENCES public.orders (org_id, order_id),
  CHECK ((outcome = 'created') = (order_id IS NOT NULL)),
  CHECK ((outcome = 'failed') = (reason IS NOT NULL))
);

-- The same guard as every business table (0008): forced, for every role,
-- USING and WITH CHECK on the company set for the transaction.
ALTER TABLE public.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.imports AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.import_rows AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- TRUNCATE skips row-level security (0008), so nobody gets it.
DO $$
BEGIN
  EXECUTE format('REVOKE TRUNCATE ON public.imports, public.import_rows FROM PUBLIC, stockroom_app, %I', current_user);
END
$$;

-- The Worker records imports and changes their status; it adds row results
-- but never changes or removes one, so a result, once written, stays.
GRANT SELECT, INSERT, UPDATE ON public.imports TO stockroom_app;
GRANT SELECT, INSERT ON public.import_rows TO stockroom_app;

COMMENT ON TABLE public.imports IS 'Bulk order imports started with bulk_import_orders and processed by the queue consumer.';
COMMENT ON TABLE public.import_rows IS 'What happened to each row of an import: created (with its order) or failed (with a reason).';
