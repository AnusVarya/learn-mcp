-- Each company's own settings (step 7; book lesson 19.11): one row per
-- company, read inside that company's transaction like any other data.
-- Same tool code, each company's own rules.
--
-- There's no shared default row: a company that hasn't set its settings gets
-- a clear "not set up yet" from get_company_settings, never someone else's or
-- a silent default. An admin creates the row with update_company_settings.
--
-- Like every migration it runs in every tenant database, so a dedicated
-- company's settings live in its own database.

CREATE TABLE public.tenant_settings (
  org_id                  text PRIMARY KEY CHECK (length(org_id) > 0),
  -- An ISO 4217 code such as PKR or USD.
  currency                text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- The month the company's financial year starts: 1 = January, 7 = July.
  fiscal_year_start_month smallint NOT NULL CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  -- An order total, in the company's currency, at or above which an order
  -- counts as large. Later steps use it (for example, to ask for approval).
  sales_threshold         numeric(14, 2) NOT NULL CHECK (sales_threshold >= 0),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  -- The user who last changed them, for the record.
  updated_by              text NOT NULL CHECK (length(updated_by) > 0)
);

ALTER TABLE public.tenant_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.tenant_settings AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The Worker reads them and, for an admin, creates or changes its company's
-- row. No DELETE: a company's settings go when the company does.
GRANT SELECT, INSERT, UPDATE ON public.tenant_settings TO stockroom_app;
