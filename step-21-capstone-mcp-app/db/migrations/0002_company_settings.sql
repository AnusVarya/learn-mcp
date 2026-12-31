-- 0002: each company's own settings, one row per company.
--
-- There's no shared default row: a company that hasn't set its settings gets
-- a clear "not set up yet", never someone else's or a silent default.

CREATE TABLE public.company_settings (
  org_id     text PRIMARY KEY CHECK (length(org_id) > 0),
  -- An ISO 4217 code such as PKR or USD.
  currency   text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- An IANA name such as Asia/Karachi, so "today" and "overdue" are the company's own.
  time_zone  text NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 64),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text NOT NULL CHECK (length(updated_by) > 0)
);

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_settings AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- TRUNCATE skips row-level security, so nobody gets it.
DO $$
BEGIN
  EXECUTE format('REVOKE TRUNCATE ON public.company_settings FROM PUBLIC, stockroom_app, %I', current_user);
END
$$;

-- No DELETE: a company's settings go when the company does.
GRANT SELECT, INSERT, UPDATE ON public.company_settings TO stockroom_app;
