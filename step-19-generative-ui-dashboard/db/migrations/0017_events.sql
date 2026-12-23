-- 0017: the events outbox (step 15).
--
-- An order and the events it causes are written in one transaction, so either
-- both are kept or neither is: a rolled-back order leaves no event behind, and
-- a saved order can't lose its event. Sending happens later, from this table,
-- through the learn-mcp-step-NN-events queue (src/events/consumer.ts).
--
-- The same rows are the history a client reads after being away (events/poll),
-- so publishing marks a row and never deletes it.
--
-- No grant or policy lets one company's transaction see another's rows, so the
-- hourly sweep for unpublished events (src/events/sweep.ts) asks company by
-- company. Like every migration this runs in every tenant database.

CREATE TABLE public.events (
  org_id       text NOT NULL CHECK (length(org_id) > 0),
  -- The event's place in its own company's series: 1, 2, 3, with no gaps. It's
  -- given out under the company's order lock (src/sales/create-order.ts), so
  -- a lower number is always committed first and a reader that has seen 7 can't
  -- later find a new 6. A shared sequence would promise neither, and would tell
  -- one company how busy the others are.
  seq          bigint NOT NULL CHECK (seq > 0),
  -- What clients recognise a repeat by. Made once, here, and never changed.
  event_id     uuid NOT NULL DEFAULT gen_random_uuid(),
  name         text NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  -- What the event is about: the order's number, or the month and its target.
  -- The unique constraint below is what makes each happen only once.
  subject      text NOT NULL CHECK (length(subject) BETWEEN 1 AND 200),
  -- The payload, checked by its Zod schema (src/events/definitions.ts).
  data         jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  -- The rest of the step 7 tenant envelope: who caused it, and in which request.
  -- For our own records; never sent to a client.
  user_id      text NOT NULL CHECK (length(user_id) > 0),
  request_id   text NOT NULL CHECK (length(request_id) > 0),
  -- Null until every subscriber's delivery has been queued.
  published_at timestamptz,
  PRIMARY KEY (org_id, seq),
  UNIQUE (org_id, name, subject)
);

-- What the sweep looks for. Normally empty, so it costs almost nothing.
CREATE INDEX events_unpublished ON public.events (org_id, seq) WHERE published_at IS NULL;

-- The same guard as every business table (0008): forced, for every role,
-- USING and WITH CHECK on the company set for the transaction.
ALTER TABLE public.events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.events AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- TRUNCATE skips row-level security (0008), so nobody gets it.
DO $$
BEGIN
  EXECUTE format('REVOKE TRUNCATE ON public.events FROM PUBLIC, stockroom_app, %I', current_user);
END
$$;

-- The Worker adds events and marks them published. It can't change what an
-- event says, or delete one.
GRANT SELECT, INSERT ON public.events TO stockroom_app;
GRANT UPDATE (published_at) ON public.events TO stockroom_app;

COMMENT ON TABLE public.events IS 'Events caused by orders, written in the same transaction as the order and published through a queue.';
