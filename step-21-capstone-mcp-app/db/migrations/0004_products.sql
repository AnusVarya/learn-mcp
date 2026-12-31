-- 0004: categories and products.
--
-- Every business table has org_id in its primary key and in every foreign key,
-- so a row can't point at another company's row even by mistake, and row-level
-- security (forced) shows each transaction only its own company's rows.
-- TRUNCATE is revoked by default (0001). Nothing here may be deleted: a product
-- that's no longer sold is archived.

CREATE TABLE public.categories (
  org_id      text NOT NULL CHECK (length(org_id) > 0),
  category_id bigint GENERATED ALWAYS AS IDENTITY,
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  PRIMARY KEY (org_id, category_id)
);
CREATE UNIQUE INDEX categories_name ON public.categories (org_id, lower(name));

CREATE TABLE public.products (
  org_id           text NOT NULL CHECK (length(org_id) > 0),
  product_id       bigint GENERATED ALWAYS AS IDENTITY,
  sku              text NOT NULL CHECK (sku ~ '^[A-Z0-9][A-Z0-9._-]{0,39}$'),
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  category_id      bigint NOT NULL,
  unit             text NOT NULL CHECK (length(unit) BETWEEN 1 AND 20),
  -- "Low" means stock at or below this.
  reorder_point    integer NOT NULL CHECK (reorder_point BETWEEN 0 AND 1000000),
  reorder_quantity integer NOT NULL CHECK (reorder_quantity BETWEEN 1 AND 1000000),
  archived         boolean NOT NULL DEFAULT false,
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, category_id) REFERENCES public.categories (org_id, category_id)
);

ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.categories FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.categories AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT ON public.categories TO stockroom_app;

ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.products AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE ON public.products TO stockroom_app;
