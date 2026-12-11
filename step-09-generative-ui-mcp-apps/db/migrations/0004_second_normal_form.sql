-- 0004: second normal form (2NF).
--
-- The rule: in a table whose key has several columns, every other column
-- depends on the whole key, not on part of it.
--
-- What breaks it in staging.sales_1nf, key (org_id, order_id, product_name):
--   - order_date, customer_name, customer_email and customer_city depend on
--     the order alone, (org_id, order_id). An order with three products
--     repeats them on three rows.
--   - product_category depends on the product alone, (org_id, product_name).
--     Basmati Rice 5kg is 'Rice & Grains' on every row it appears on.
--   - unit_price and quantity do depend on the whole key: they are what this
--     order paid for, and how many of, this product. They stay with the line.
--
-- The fix: one table for each part of the key.
--   orders_2nf       (org_id, order_id):               the order's own facts
--   products_2nf     (org_id, product_name):           the product's own facts
--   order_lines_2nf  (org_id, order_id, product_name): what was sold on the order
--
-- Each table's primary key also checks the claim. If an order had two
-- different dates, or a product two categories, the SELECT DISTINCT below
-- would produce two rows with one key and this migration would fail.

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_id       text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_id)
);

INSERT INTO staging.orders_2nf
SELECT DISTINCT org_id, order_id, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf;

-- A product's price in the sheet is what it sold for on that day, and
-- Sunflower Oil 5L sold for 2950.00 until July 2026 and 3150.00 after. The
-- product's own price, its list price, is the latest one. The price each
-- order actually paid stays on order_lines_2nf (see 0005 for why).
CREATE TABLE staging.products_2nf (
  org_id           text NOT NULL,
  product_name     text NOT NULL,
  product_category text NOT NULL,
  list_price       numeric(10, 2) NOT NULL,
  PRIMARY KEY (org_id, product_name)
);

INSERT INTO staging.products_2nf
SELECT DISTINCT ON (org_id, product_name) org_id, product_name, product_category, unit_price
FROM staging.sales_1nf
ORDER BY org_id, product_name, order_date DESC, order_id DESC;

-- Every line must belong to an order and a product that exist, in the same
-- company: the foreign keys include org_id.
CREATE TABLE staging.order_lines_2nf (
  org_id       text NOT NULL,
  order_id     text NOT NULL,
  product_name text NOT NULL,
  unit_price   numeric(10, 2) NOT NULL,
  quantity     integer NOT NULL,
  PRIMARY KEY (org_id, order_id, product_name),
  FOREIGN KEY (org_id, order_id) REFERENCES staging.orders_2nf (org_id, order_id),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

INSERT INTO staging.order_lines_2nf
SELECT org_id, order_id, product_name, unit_price, quantity
FROM staging.sales_1nf;

COMMENT ON TABLE staging.orders_2nf IS 'Normalization step 2 (2NF): one row per order. Kept to show the walkthrough.';
COMMENT ON TABLE staging.products_2nf IS 'Normalization step 2 (2NF): one row per product. Kept to show the walkthrough.';
COMMENT ON TABLE staging.order_lines_2nf IS 'Normalization step 2 (2NF): one row per product on an order. Kept to show the walkthrough.';
