-- 0005: third normal form (3NF), and the tables the server uses.
--
-- The rule: every non-key column depends on the key, the whole key and
-- nothing but the key. No column may depend on another non-key column.
--
-- What breaks it after 2NF:
--   - staging.orders_2nf, key (org_id, order_id): customer_name and
--     customer_city depend on customer_email, not on the order. That's a
--     transitive dependency (order -> customer -> city), and it's exactly what
--     gave Gulshan Mart two cities: its city was stored once per order, so
--     updating some orders and not others was possible. A customer becomes a
--     row of its own, and an order points at it.
--   - staging.products_2nf, key (org_id, product_name): the category is a
--     thing of its own, typed out as text on every product. With a
--     categories table each name is stored once, a product can only point at
--     a category that exists, so there are no near-duplicates such as
--     'Rice & Grain', and a category can exist before any product is in it.
--
-- The result, in the public schema:
--   categories, products, customers, orders, order_items
--
-- Every row is owned by a company (org_id, the company from step 4), and the
-- company is part of every primary key and every foreign key (book lesson
-- 19.7). So an order can only point at a customer of the same company, and
-- an order item only at an order and a product of the same company: a row
-- that tried to point across companies would name a key that doesn't exist.
--
-- The copy we keep on purpose: order_items.unit_price. In 3NF terms it looks
-- like the product's price stored again. It isn't the same fact: it's the
-- price this order paid, fixed when the sale happened, while
-- products.list_price is what the product costs today. Sunflower Oil 5L shows
-- the difference: 14 lines sold at 2950.00 before July 2026, 7 at 3150.00
-- after, and a list price of 3150.00 now. If order lines read the price from
-- products, raising a price would silently rewrite every past invoice and
-- every revenue report.
--
-- IDs: customers, categories and products get a generated number
-- (customer_id and so on), because names and emails can change. Orders keep
-- their business number (order_id, such as 'SO-10001'), which never changes.

CREATE TABLE categories (
  org_id      text   NOT NULL CHECK (org_id <> ''),
  category_id bigint GENERATED ALWAYS AS IDENTITY,
  name        text   NOT NULL CHECK (btrim(name) <> ''),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE products (
  org_id      text   NOT NULL CHECK (org_id <> ''),
  product_id  bigint GENERATED ALWAYS AS IDENTITY,
  category_id bigint NOT NULL,
  name        text   NOT NULL CHECK (btrim(name) <> ''),
  list_price  numeric(10, 2) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE customers (
  org_id      text   NOT NULL CHECK (org_id <> ''),
  customer_id bigint GENERATED ALWAYS AS IDENTITY,
  name        text   NOT NULL CHECK (btrim(name) <> ''),
  -- Stored in lowercase, so 'Orders@GulshanMart.pk' can't become a second customer.
  email       text   NOT NULL CHECK (email = lower(email) AND email LIKE '_%@_%._%'),
  city        text   NOT NULL CHECK (btrim(city) <> ''),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE orders (
  org_id      text   NOT NULL CHECK (org_id <> ''),
  order_id    text   NOT NULL CHECK (btrim(order_id) <> ''),
  customer_id bigint NOT NULL,
  order_date  date   NOT NULL,
  PRIMARY KEY (org_id, order_id),
  -- No ON DELETE: a customer who has orders can't be deleted, so the
  -- delete anomaly from the flat sheet can't happen here.
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
  org_id     text   NOT NULL CHECK (org_id <> ''),
  order_id   text   NOT NULL,
  product_id bigint NOT NULL,
  quantity   integer NOT NULL CHECK (quantity > 0),
  -- The price this order paid: a copy on purpose (see the top of this file).
  unit_price numeric(10, 2) NOT NULL CHECK (unit_price >= 0),
  -- One line per product per order: buying more of it changes the quantity.
  PRIMARY KEY (org_id, order_id, product_id),
  -- An order's items go with it if the order is deleted.
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- Postgres indexes primary keys and UNIQUE columns itself, but not the
-- columns a foreign key points from. These serve "orders of this customer",
-- "products in this category" and "sales of this product".
CREATE INDEX orders_customer_idx ON orders (org_id, customer_id);
CREATE INDEX products_category_idx ON products (org_id, category_id);
CREATE INDEX order_items_product_idx ON order_items (org_id, product_id);

COMMENT ON TABLE categories IS 'Product categories, one row per category per company.';
COMMENT ON TABLE products IS 'What the company sells. list_price is the current price; past sales keep their own price on order_items.';
COMMENT ON TABLE customers IS 'The shops and distributors that buy from the company, one row per customer (unique email).';
COMMENT ON TABLE orders IS 'One row per order: who placed it and when.';
COMMENT ON TABLE order_items IS 'One row per product on an order, with the quantity and the price that order paid.';
COMMENT ON COLUMN products.list_price IS 'The product''s current price, in Pakistani rupees.';
COMMENT ON COLUMN order_items.unit_price IS 'The price this order paid for one unit, in Pakistani rupees. Kept even when list_price changes.';

-- Move the demo company's data out of the 2NF tables, in dependency order:
-- a row can only be inserted once the rows it points at exist.

INSERT INTO categories (org_id, name)
SELECT DISTINCT org_id, product_category
FROM staging.products_2nf
ORDER BY org_id, product_category;

INSERT INTO products (org_id, category_id, name, list_price)
SELECT p.org_id, c.category_id, p.product_name, p.list_price
FROM staging.products_2nf AS p
JOIN categories AS c ON c.org_id = p.org_id AND c.name = p.product_category
ORDER BY p.org_id, p.product_name;

-- One row per customer. The sheet gave Gulshan Mart two cities; the city on
-- its most recent order wins, because it's the latest thing we were told.
INSERT INTO customers (org_id, name, email, city)
SELECT org_id, customer_name, email, customer_city
FROM (
  SELECT DISTINCT ON (org_id, lower(customer_email))
         org_id, customer_name, lower(customer_email) AS email, customer_city
  FROM staging.orders_2nf
  ORDER BY org_id, lower(customer_email), order_date DESC, order_id DESC
) AS latest
ORDER BY org_id, customer_name;

INSERT INTO orders (org_id, order_id, customer_id, order_date)
SELECT o.org_id, o.order_id, c.customer_id, o.order_date
FROM staging.orders_2nf AS o
JOIN customers AS c ON c.org_id = o.org_id AND c.email = lower(o.customer_email)
ORDER BY o.org_id, o.order_id;

INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT l.org_id, l.order_id, p.product_id, l.quantity, l.unit_price
FROM staging.order_lines_2nf AS l
JOIN products AS p ON p.org_id = l.org_id AND p.name = l.product_name
ORDER BY l.org_id, l.order_id, p.product_id;
