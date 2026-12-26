-- 0019: plans and Stripe billing (step 20).
--
-- Three tables, all in the shared database (also for dedicated companies),
-- each under the same forced row-level security as every business table.
--   company_billing   the company's plan, and the Stripe subscription behind it
--   checkout_sessions which company each Checkout session was created for
--   stripe_events     the Stripe events already processed, once each

CREATE TABLE public.company_billing (
  org_id                 text PRIMARY KEY CHECK (length(org_id) > 0),
  plan                   text NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'team', 'business')),
  status                 text NOT NULL DEFAULT 'none' CHECK (length(status) BETWEEN 1 AND 40),
  stripe_customer_id     text,
  stripe_subscription_id text,
  -- Stripe's "created" time of the last event applied, in seconds. Older events are ignored.
  last_event_created     bigint NOT NULL DEFAULT 0,
  updated_at             timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.checkout_sessions (
  org_id          text NOT NULL CHECK (length(org_id) > 0),
  session_id      text NOT NULL CHECK (length(session_id) BETWEEN 1 AND 255),
  plan            text NOT NULL CHECK (plan IN ('team', 'business')),
  created_by      text NOT NULL CHECK (length(created_by) BETWEEN 1 AND 100),
  subscription_id text CHECK (length(subscription_id) BETWEEN 1 AND 255),
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, session_id)
);
CREATE UNIQUE INDEX checkout_sessions_by_session ON public.checkout_sessions (session_id);
CREATE UNIQUE INDEX checkout_sessions_by_subscription ON public.checkout_sessions (subscription_id);

CREATE TABLE public.stripe_events (
  org_id      text NOT NULL CHECK (length(org_id) > 0),
  event_id    text NOT NULL CHECK (length(event_id) BETWEEN 1 AND 255),
  type        text NOT NULL CHECK (length(type) <= 100),
  created     bigint NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id)
);
CREATE UNIQUE INDEX stripe_events_once ON public.stripe_events (event_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['company_billing', 'checkout_sessions', 'stripe_events'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON public.%I AS PERMISSIVE FOR ALL TO PUBLIC '
      'USING (org_id = current_setting(''app.tenant_id'', true)) '
      'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
    EXECUTE format('REVOKE TRUNCATE ON public.%I FROM PUBLIC, stockroom_app, %I', t, current_user);
  END LOOP;
END
$$;

-- The webhook has no signed-in user, so no company is set yet. This lets the
-- Worker read the one row whose Stripe ID it names for that transaction, and
-- nothing else (src/db/client.ts, companyForStripeId). Reading only.
CREATE POLICY stripe_lookup ON public.checkout_sessions AS PERMISSIVE FOR SELECT TO stockroom_app
  USING (session_id = current_setting('app.stripe_session_id', true)
         OR subscription_id = current_setting('app.stripe_subscription_id', true));

GRANT SELECT, INSERT, UPDATE ON public.company_billing, public.checkout_sessions TO stockroom_app;
GRANT SELECT, INSERT ON public.stripe_events TO stockroom_app;
