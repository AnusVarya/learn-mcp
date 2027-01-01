-- 0008: reminders the purchase-order Workflow raises when nobody acts.
--
-- A reminder is stale once the order has moved on; the transaction that moves
-- the order sets resolved_at.

CREATE TABLE public.purchase_order_reminders (
  org_id      text NOT NULL CHECK (length(org_id) > 0),
  po_number   integer NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('approval', 'delivery')),
  level       text NOT NULL CHECK (level IN ('reminder', 'escalation')),
  raised_at   timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  PRIMARY KEY (org_id, po_number, kind, level),
  FOREIGN KEY (org_id, po_number) REFERENCES public.purchase_orders (org_id, po_number)
);

ALTER TABLE public.purchase_order_reminders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchase_order_reminders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.purchase_order_reminders AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE ON public.purchase_order_reminders TO stockroom_app;
