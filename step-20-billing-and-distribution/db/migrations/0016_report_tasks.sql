-- 0016: sales reports as MCP tasks (step 14).
--
-- A task is a report seen through the MCP Tasks extension (src/reports/tasks.ts):
-- the task's ID, the Workflow run's ID and report_id are the same UUID, so a
-- task needs no table of its own, only a little more on the report's row.
--
-- Instruction 3 uses updated_at and failure_kind. The rest is for instruction 4
-- (longer reports, the size confirmation and cancelling), added here so every
-- tenant database is migrated once for this step.

ALTER TABLE public.sales_reports
  -- A task says when it last changed. Every UPDATE in src/reports/store.ts sets it.
  ADD COLUMN updated_at     timestamptz NOT NULL DEFAULT now(),
  -- Why a failed report failed. A task must tell these apart:
  -- too_many_orders: the job ran properly and the answer is "no". The task
  --                  completes, with that as the tool's error.
  -- run_stopped:     the job itself broke. The task fails.
  -- Null on reports that failed before this migration.
  ADD COLUMN failure_kind   text CHECK (failure_kind IN ('too_many_orders', 'run_stopped')),
  -- How many orders a long report would read, for the question the user is
  -- asked before it runs. Null when nothing was asked.
  ADD COLUMN orders_to_read integer CHECK (orders_to_read >= 0);

ALTER TABLE public.sales_reports
  ADD CONSTRAINT sales_reports_failure_kind_only_if_failed CHECK (failure_kind IS NULL OR status = 'failed');

-- Two more statuses:
-- awaiting_confirmation: a long report; the person who started it must confirm
--                        its size before it reads anything.
-- cancelled:             they cancelled it, or didn't confirm it.
--
-- Postgres can't edit a CHECK, so each one that lists statuses or steps is
-- replaced. Migration 0015 didn't name them; these are the names Postgres gave.
ALTER TABLE public.sales_reports
  DROP CONSTRAINT sales_reports_status_check,
  DROP CONSTRAINT sales_reports_current_step_check,
  DROP CONSTRAINT sales_reports_check,   -- exactly one year
  DROP CONSTRAINT sales_reports_check4,  -- finished_at only once it's over
  DROP CONSTRAINT sales_reports_check5;  -- status_reason only if it ended badly

ALTER TABLE public.sales_reports
  ADD CONSTRAINT sales_reports_status_check CHECK (status IN
    ('queued', 'awaiting_confirmation', 'running', 'awaiting_approval', 'published', 'refused', 'expired', 'cancelled', 'failed')),
  ADD CONSTRAINT sales_reports_current_step_check CHECK (current_step IN
    ('wait for confirmation', 'read orders', 'save report', 'wait for approval', 'publish')),
  -- Whole months, from one year to three.
  ADD CONSTRAINT sales_reports_period_check CHECK (
    extract(day FROM period_from) = 1
    AND extract(day FROM period_to + 1) = 1
    AND period_to + 1 >= period_from + interval '1 year'
    AND period_to + 1 <= period_from + interval '3 years'
  ),
  ADD CONSTRAINT sales_reports_finished_at_check CHECK (
    (status IN ('published', 'refused', 'expired', 'cancelled', 'failed')) = (finished_at IS NOT NULL)
  ),
  ADD CONSTRAINT sales_reports_status_reason_set_check CHECK (
    (status IN ('refused', 'expired', 'cancelled', 'failed')) = (status_reason IS NOT NULL)
  );

-- Still one unfinished report per person, now per period: a year and the 18
-- months that start on the same day are different reports.
DROP INDEX public.sales_reports_one_active;
CREATE UNIQUE INDEX sales_reports_one_active ON public.sales_reports (org_id, created_by, period_from, period_to)
  WHERE status IN ('queued', 'awaiting_confirmation', 'running', 'awaiting_approval');

-- Row-level security already covers the new columns. The Worker may set them.
GRANT UPDATE (updated_at, failure_kind, orders_to_read) ON public.sales_reports TO stockroom_app;
