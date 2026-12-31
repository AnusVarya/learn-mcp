-- 0005: suppliers, and what each one charges for each product.

CREATE TABLE public.suppliers (
  org_id         text NOT NULL CHECK (length(org_id) > 0),
  supplier_id    bigint GENERATED ALWAYS AS IDENTITY,
  name           text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  email          text CHECK (length(email) <= 254),
  phone          text CHECK (length(phone) <= 40),
  lead_time_days integer NOT NULL CHECK (lead_time_days BETWEEN 0 AND 365),
  payment_terms  text CHECK (length(payment_terms) <= 200),
  notes          text CHECK (length(notes) <= 1000),
  PRIMARY KEY (org_id, supplier_id)
);
CREATE UNIQUE INDEX suppliers_name ON public.suppliers (org_id, lower(name));

CREATE TABLE public.supplier_products (
  org_id             text NOT NULL CHECK (length(org_id) > 0),
  supplier_id        bigint NOT NULL,
  product_id         bigint NOT NULL,
  supplier_sku       text CHECK (length(supplier_sku) <= 60),
  unit_cost          numeric(12,2) NOT NULL CHECK (unit_cost >= 0),
  min_order_quantity integer NOT NULL DEFAULT 1 CHECK (min_order_quantity BETWEEN 1 AND 1000000),
  preferred          boolean NOT NULL DEFAULT false,
  PRIMARY KEY (org_id, supplier_id, product_id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES public.suppliers (org_id, supplier_id),
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, product_id)
);
-- At most one preferred supplier for a product.
CREATE UNIQUE INDEX supplier_products_preferred ON public.supplier_products (org_id, product_id) WHERE preferred;

ALTER TABLE public.suppliers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.suppliers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.suppliers AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE ON public.suppliers TO stockroom_app;

ALTER TABLE public.supplier_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.supplier_products FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.supplier_products AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE ON public.supplier_products TO stockroom_app;
