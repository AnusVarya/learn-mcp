-- 0006: purchase orders and stock movements.
--
-- Nothing that can be added up is stored: stock on hand is the sum of the
-- movements, and what a purchase order has received is the sum of the receipts
-- that name it.

CREATE TABLE public.purchase_orders (
  org_id        text NOT NULL CHECK (length(org_id) > 0),
  -- Numbered 1, 2, 3... within each company, so it says nothing about others.
  po_number     integer NOT NULL CHECK (po_number > 0),
  supplier_id   bigint NOT NULL,
  status        text NOT NULL DEFAULT 'draft'
                CHECK (status IN ('draft', 'approved', 'sent', 'partly_received', 'received', 'cancelled')),
  expected_date date NOT NULL,
  notes         text CHECK (length(notes) <= 1000),
  -- Makes a retried create return the same order.
  request_key   text NOT NULL CHECK (length(request_key) BETWEEN 8 AND 64),
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  approved_by   text,
  approved_at   timestamptz,
  sent_by       text,
  sent_at       timestamptz,
  cancelled_by  text,
  cancelled_at  timestamptz,
  cancel_reason text CHECK (length(cancel_reason) <= 300),
  PRIMARY KEY (org_id, po_number),
  UNIQUE (org_id, request_key),
  FOREIGN KEY (org_id, supplier_id) REFERENCES public.suppliers (org_id, supplier_id)
);
CREATE INDEX purchase_orders_by_status ON public.purchase_orders (org_id, status, expected_date);

CREATE TABLE public.purchase_order_lines (
  org_id     text NOT NULL CHECK (length(org_id) > 0),
  po_number  integer NOT NULL,
  product_id bigint NOT NULL,
  quantity   integer NOT NULL CHECK (quantity BETWEEN 1 AND 1000000),
  -- What the supplier charged when the order was made.
  unit_cost  numeric(12,2) NOT NULL CHECK (unit_cost >= 0),
  PRIMARY KEY (org_id, po_number, product_id),
  FOREIGN KEY (org_id, po_number) REFERENCES public.purchase_orders (org_id, po_number),
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, product_id)
);

CREATE TABLE public.stock_movements (
  org_id      text NOT NULL CHECK (length(org_id) > 0),
  movement_id bigint GENERATED ALWAYS AS IDENTITY,
  product_id  bigint NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('receipt', 'issue', 'adjustment')),
  -- Signed: what it adds to stock. A count that matched is an adjustment of 0.
  quantity    integer NOT NULL,
  reason      text NOT NULL CHECK (length(reason) BETWEEN 1 AND 300),
  po_number   integer,
  request_key text NOT NULL CHECK (length(request_key) BETWEEN 8 AND 64),
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, movement_id),
  UNIQUE (org_id, request_key, product_id),
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, product_id),
  FOREIGN KEY (org_id, po_number, product_id) REFERENCES public.purchase_order_lines (org_id, po_number, product_id),
  CHECK ((kind = 'receipt' AND quantity > 0) OR (kind = 'issue' AND quantity < 0) OR kind = 'adjustment'),
  CHECK (po_number IS NULL OR kind = 'receipt')
);
CREATE INDEX stock_movements_by_product ON public.stock_movements (org_id, product_id, created_at DESC);

ALTER TABLE public.purchase_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchase_orders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.purchase_orders AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE ON public.purchase_orders TO stockroom_app;

ALTER TABLE public.purchase_order_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchase_order_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.purchase_order_lines AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT ON public.purchase_order_lines TO stockroom_app;

-- Append-only for the Worker: a mistake is corrected with a new movement.
ALTER TABLE public.stock_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_movements FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.stock_movements AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT ON public.stock_movements TO stockroom_app;

-- security_invoker: the view reads with the caller's rights, so row-level
-- security applies through it.
CREATE VIEW public.stock_levels WITH (security_invoker = true) AS
  SELECT p.org_id, p.product_id,
         coalesce((SELECT sum(m.quantity) FROM public.stock_movements m
                   WHERE m.org_id = p.org_id AND m.product_id = p.product_id), 0)::int AS on_hand,
         -- Still to arrive on orders that have been approved.
         coalesce((SELECT sum(greatest(l.quantity - coalesce((SELECT sum(r.quantity) FROM public.stock_movements r
                                 WHERE r.org_id = l.org_id AND r.po_number = l.po_number AND r.product_id = l.product_id), 0), 0))
                   FROM public.purchase_order_lines l
                   JOIN public.purchase_orders o USING (org_id, po_number)
                   WHERE l.org_id = p.org_id AND l.product_id = p.product_id
                     AND o.status IN ('approved', 'sent', 'partly_received')), 0)::int AS on_order
  FROM public.products p;
GRANT SELECT ON public.stock_levels TO stockroom_app;
