-- 0015: yearly sales reports (step 13).
--
-- The generate_sales_report Workflow (src/reports/workflow.ts) builds a report
-- in the background and keeps its progress and its result here. Neon holds the
-- progress, not only the Workflow run, because a run's own status doesn't say
-- which step it's on, and a finished run is forgotten after a few days.
--
-- One row per report. report_id is also the Workflow run's ID, so a run and
-- its row always lead to each other. The row belongs to a company (org_id) and
-- to the user who started it (created_by).

CREATE TABLE public.sales_reports (
  org_id        text NOT NULL CHECK (length(org_id) > 0),
  report_id     uuid NOT NULL,
  -- The user who started it. Their membership is re-checked before the report
  -- is saved and before it is published.
  created_by    text NOT NULL CHECK (length(created_by) > 0),
  -- queued:            recorded; the run hasn't started work yet.
  -- running:           reading orders or saving the report.
  -- awaiting_approval: the report is saved; an admin must approve it.
  -- published:         approved; everyone in the company may read it.
  -- refused:           the starter or the approver lost the right to do this.
  -- expired:           nobody approved it in time.
  -- failed:            it couldn't be finished (status_reason says why).
  status        text NOT NULL DEFAULT 'queued'
                CHECK (status IN ('queued', 'running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  -- What it is doing now; null before it starts and once it's over. Adding up
  -- the totals isn't listed: it takes an instant and touches no database.
  current_step  text CHECK (current_step IN ('read orders', 'save report', 'wait for approval', 'publish')),
  -- How many pages of orders have been read. Set to the page's number, never
  -- added to, so a step that runs twice can't count a page twice.
  pages_read    integer NOT NULL DEFAULT 0 CHECK (pages_read >= 0),
  -- The year it covers, both days included.
  period_from   date NOT NULL,
  period_to     date NOT NULL,
  -- The finished report (the shape is SalesReport in src/reports/totals.ts).
  report        jsonb,
  -- Why it was refused, expired or failed, worded for the user.
  status_reason text CHECK (length(status_reason) <= 500),
  approved_by   text CHECK (length(approved_by) > 0),
  created_at    timestamptz NOT NULL DEFAULT now(),
  saved_at      timestamptz,
  finished_at   timestamptz,
  PRIMARY KEY (org_id, report_id),
  -- Exactly one year.
  CHECK (period_to = (period_from + interval '1 year' - interval '1 day')::date),
  CHECK ((report IS NULL) = (saved_at IS NULL)),
  CHECK (status NOT IN ('awaiting_approval', 'published') OR report IS NOT NULL),
  CHECK (status <> 'published' OR approved_by IS NOT NULL),
  CHECK ((status IN ('published', 'refused', 'expired', 'failed')) = (finished_at IS NOT NULL)),
  CHECK ((status IN ('refused', 'expired', 'failed')) = (status_reason IS NOT NULL))
);

-- Finding a person's latest reports.
CREATE INDEX sales_reports_by_creator ON public.sales_reports (org_id, created_by, created_at DESC);

-- One unfinished report per person per year, so asking twice (a model that
-- calls the tool again, two quick clicks) can't start the same work twice.
CREATE UNIQUE INDEX sales_reports_one_active ON public.sales_reports (org_id, created_by, period_from)
  WHERE status IN ('queued', 'running', 'awaiting_approval');

-- The same guard as every business table (0008): forced, for every role,
-- USING and WITH CHECK on the company set for the transaction.
ALTER TABLE public.sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.sales_reports AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- TRUNCATE skips row-level security (0008), so nobody gets it.
DO $$
BEGIN
  EXECUTE format('REVOKE TRUNCATE ON public.sales_reports FROM PUBLIC, stockroom_app, %I', current_user);
END
$$;

-- The Worker may move a report along, but never change whose it is, which
-- year it covers or when it was started, and never delete one.
GRANT SELECT, INSERT ON public.sales_reports TO stockroom_app;
GRANT UPDATE (status, current_step, pages_read, report, status_reason, approved_by, saved_at, finished_at)
  ON public.sales_reports TO stockroom_app;

COMMENT ON TABLE public.sales_reports IS 'Yearly sales reports built in the background by the generate_sales_report Workflow: progress, result and approval.';
