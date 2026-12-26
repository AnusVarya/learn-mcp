-- 0018: the audit log of tool calls (step 16, threat model R9).
--
-- One row per tool call that reached a tool: who (the user ID and the app),
-- which tool, when, how long it took, how it ended, and a summary of the
-- arguments with every secret and every piece of personal text taken out
-- (src/audit/audit.ts decides what goes in; this table only checks shapes).
-- Never a token, a password, an email address in full, a name or a CSV.
--
-- Per company, under the same row-level security as every business table,
-- so one company can never read another's log. The connector role may add
-- rows and read them, never change or delete them: the log is append-only
-- for the Worker. Only the owner role (migrations, by hand) can prune it.

CREATE TABLE public.audit_log (
  org_id       text NOT NULL CHECK (length(org_id) > 0),
  audit_id     uuid NOT NULL DEFAULT gen_random_uuid(),
  at           timestamptz NOT NULL DEFAULT now(),
  user_id      text NOT NULL CHECK (length(user_id) BETWEEN 1 AND 100),
  client_id    text NOT NULL CHECK (length(client_id) <= 300),
  tool         text NOT NULL CHECK (tool ~ '^[a-z_]{1,64}$'),
  outcome      text NOT NULL CHECK (outcome IN ('ok', 'error', 'confirmation_requested', 'failed')),
  args_summary jsonb NOT NULL CHECK (jsonb_typeof(args_summary) = 'object' AND length(args_summary::text) <= 2000),
  duration_ms  integer NOT NULL CHECK (duration_ms >= 0),
  request_id   text NOT NULL CHECK (length(request_id) BETWEEN 1 AND 100),
  PRIMARY KEY (org_id, audit_id)
);

-- "What happened in this company lately", newest first.
CREATE INDEX audit_log_by_time ON public.audit_log (org_id, at DESC);

ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.audit_log AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- TRUNCATE skips row-level security, so nobody gets it (as for every business table).
DO $$
BEGIN
  EXECUTE format('REVOKE TRUNCATE ON public.audit_log FROM PUBLIC, stockroom_app, %I', current_user);
END
$$;

-- Append-only for the Worker: no UPDATE, no DELETE.
GRANT SELECT, INSERT ON public.audit_log TO stockroom_app;

COMMENT ON TABLE public.audit_log IS 'Tool calls: who, which tool, when, how it ended. No secrets, no personal text. Append-only for stockroom_app.';
