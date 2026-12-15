-- 0013: each company's playbook (step 10; book lessons 20.11 and 20.12).
--
-- The facts the company-playbook skill is built from: a monthly revenue
-- target, product terms and sign-off steps, set by the company's admins with
-- update_company_playbook. One row per company, read inside that company's
-- transaction like any other data, so one company's playbook can never be
-- built from another's.
--
-- It is plain data. The server renders it into the skill as quoted lines under
-- a fixed heading (src/skills/company-playbook.ts), never as instructions to
-- the model, and the tool refuses newlines and Markdown, so an admin's text
-- can't add a heading or step of its own.
--
-- No row means no playbook: the company simply isn't offered the skill. Like
-- every migration it runs in every tenant database, so a dedicated company's
-- playbook lives in its own database.

CREATE TABLE public.tenant_playbook (
  org_id                 text PRIMARY KEY CHECK (length(org_id) > 0),
  -- Revenue the company aims for in a month, in its currency. NULL: not set.
  monthly_revenue_target numeric(14, 2) CHECK (monthly_revenue_target >= 0),
  -- Short lines, in order. The tool checks each line (at most 200 characters,
  -- no newlines or Markdown); these checks are the database's backstop.
  product_terms          text[] NOT NULL DEFAULT '{}'
                         CHECK (cardinality(product_terms) <= 10
                                AND length(array_to_string(product_terms, '')) <= 2000),
  sign_off_steps         text[] NOT NULL DEFAULT '{}'
                         CHECK (cardinality(sign_off_steps) <= 8
                                AND length(array_to_string(sign_off_steps, '')) <= 1600),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  -- The admin who last changed it, for the record.
  updated_by             text NOT NULL CHECK (length(updated_by) > 0)
);

-- The same guard as every business table (0008): forced, for every role,
-- USING and WITH CHECK on the company set for the transaction.
ALTER TABLE public.tenant_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_playbook FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.tenant_playbook AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- TRUNCATE skips row-level security (0008), so nobody gets it.
DO $$
BEGIN
  EXECUTE format('REVOKE TRUNCATE ON public.tenant_playbook FROM PUBLIC, stockroom_app, %I', current_user);
END
$$;

-- The Worker reads it (to build the skill) and, for an admin, creates or
-- changes its company's row. No DELETE: a playbook goes when the company does.
GRANT SELECT, INSERT, UPDATE ON public.tenant_playbook TO stockroom_app;

COMMENT ON TABLE public.tenant_playbook IS 'Each company''s playbook (revenue target, product terms, sign-off steps), served to its own users as the company-playbook skill.';
