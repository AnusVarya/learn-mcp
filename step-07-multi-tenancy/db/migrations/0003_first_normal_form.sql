-- 0003: first normal form (1NF).
--
-- The rule: every cell holds one value, and there are no repeating groups,
-- so each row is one fact you can pick out by a key.
--
-- What breaks it in staging.flat_sales: four rows (orders SO-10052,
-- SO-10057, SO-10142 and SO-10155) hold a whole order in one row, as lists in
-- product_name, product_category, unit_price and quantity, for example
--   product_name 'Chakki Atta 10kg, Salted Crisps x24', quantity '8, 1'.
-- You can't total, filter or join on a cell like that, and because those
-- cells must hold lists, unit_price and quantity are text, not numbers.
--
-- The fix: one row per product per order. Each list is split, the nth
-- product paired with the nth category, price and quantity, and the prices and
-- quantities become real numbers. The 383 sheet rows become 390 order lines.
--
-- The key: (org_id, order_id, product_name). No order lists the same product
-- twice, so an order and a product pick out exactly one line, in one company.

CREATE TABLE staging.sales_1nf (
  org_id           text NOT NULL,
  order_id         text NOT NULL,
  order_date       date NOT NULL,
  customer_name    text NOT NULL,
  customer_email   text NOT NULL,
  customer_city    text NOT NULL,
  product_name     text NOT NULL,
  product_category text NOT NULL,
  unit_price       numeric(10, 2) NOT NULL,
  quantity         integer NOT NULL,
  PRIMARY KEY (org_id, order_id, product_name)
);

-- A list cell is only safe to split if every list in the row has the same
-- length: three products need three categories, prices and quantities. Stop
-- the migration (and roll it back) if any row doesn't.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM staging.flat_sales,
         LATERAL (SELECT cardinality(regexp_split_to_array(product_name, '\s*,\s*'))     AS products,
                         cardinality(regexp_split_to_array(product_category, '\s*,\s*')) AS categories,
                         cardinality(regexp_split_to_array(unit_price, '\s*,\s*'))       AS prices,
                         cardinality(regexp_split_to_array(quantity, '\s*,\s*'))         AS quantities) AS n
    WHERE n.categories <> n.products OR n.prices <> n.products OR n.quantities <> n.products
  ) THEN
    RAISE EXCEPTION 'A flat_sales row has lists of different lengths, so it can''t be split safely';
  END IF;
END
$$;

-- unnest() with several arrays walks them side by side: the first product
-- with the first category, price and quantity, and so on. A single-value
-- cell is a one-item list, so ordinary rows pass through unchanged.
INSERT INTO staging.sales_1nf
  (org_id, order_id, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, unit_price, quantity)
SELECT f.org_id, f.order_id, f.order_date, f.customer_name, f.customer_email, f.customer_city,
       item.product_name, item.product_category, item.unit_price::numeric(10, 2), item.quantity::integer
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
  regexp_split_to_array(f.product_name, '\s*,\s*'),
  regexp_split_to_array(f.product_category, '\s*,\s*'),
  regexp_split_to_array(f.unit_price, '\s*,\s*'),
  regexp_split_to_array(f.quantity, '\s*,\s*')
) AS item(product_name, product_category, unit_price, quantity);

COMMENT ON TABLE staging.sales_1nf IS
  'Normalization step 1 (1NF): flat_sales with one product per row and numeric prices and quantities. Kept to show the walkthrough.';
