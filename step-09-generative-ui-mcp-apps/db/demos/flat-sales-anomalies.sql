-- Update, insert and delete anomalies in staging.flat_sales (migration 0001).
-- Run it with: npm run db:sql -- db/demos/flat-sales-anomalies.sql
-- Every change is inside BEGIN ... ROLLBACK, so the table is the same afterwards.
-- Before each statement runs, guess what it will return.

-- ===== The sheet already disagrees with itself =====
-- Each customer's details are typed again on every row. Which customers have
-- more than one city?
SELECT customer_email, array_agg(DISTINCT customer_city) AS cities, count(*) AS rows
FROM staging.flat_sales
GROUP BY customer_email
HAVING count(DISTINCT customer_city) > 1;

-- So "sales by city" counts Gulshan Mart's orders in two cities.
SELECT customer_city, count(DISTINCT order_id) AS orders
FROM staging.flat_sales
WHERE customer_name = 'Gulshan Mart'
GROUP BY customer_city
ORDER BY customer_city;

-- ===== 1. Update anomaly: one fact, stored on many rows =====
-- Liberty Grocers moves to Islamabad. A clerk updates the order on screen,
-- its latest, SO-10175.
BEGIN;
UPDATE staging.flat_sales SET customer_city = 'Islamabad' WHERE order_id = 'SO-10175';

-- Now the sheet says Liberty Grocers is in two cities at once.
SELECT customer_city, count(*) AS rows
FROM staging.flat_sales
WHERE customer_email = 'accounts@libertygrocers.pk'
GROUP BY customer_city
ORDER BY customer_city;

-- The only correct fix is to change every row the customer has ever had.
UPDATE staging.flat_sales SET customer_city = 'Islamabad' WHERE customer_email = 'accounts@libertygrocers.pk';
ROLLBACK;

-- ===== 2. Insert anomaly: a fact with nowhere to go =====
-- Stockroom starts selling Green Tea 200g at 780.00. Nobody has ordered it
-- yet, so there is no order line to put it on.
BEGIN;
SAVEPOINT new_product;
INSERT INTO staging.flat_sales (row_no, org_id, product_name, product_category, unit_price)
VALUES (384, 'demo-company', 'Green Tea 200g', 'Beverages', '780.00');
ROLLBACK TO SAVEPOINT new_product;

-- The workaround people use: a made-up order line with quantity 0.
INSERT INTO staging.flat_sales
  (row_no, org_id, order_id, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, unit_price, quantity)
VALUES (384, 'demo-company', 'SO-PLACEHOLDER', '2026-12-01', '(no customer)', 'none@example.com', '-',
        'Green Tea 200g', 'Beverages', '780.00', '0');

-- Now every report has to know to skip it: the counts are already wrong.
SELECT count(DISTINCT order_id) AS orders, count(DISTINCT customer_email) AS customers
FROM staging.flat_sales;
ROLLBACK;

-- ===== 3. Delete anomaly: deleting one fact deletes others =====
-- Quetta Fresh Supplies cancels its only order, SO-10049. It was also the
-- only sale of Saffron 1g.
BEGIN;
DELETE FROM staging.flat_sales WHERE order_id = 'SO-10049';

-- The order is gone, and so is everything the sheet knew about the customer
-- (email, city) and the product (category, price).
SELECT
  count(*) FILTER (WHERE customer_email = 'sales@quettafresh.pk') AS quetta_rows,
  count(*) FILTER (WHERE product_name LIKE '%Saffron%') AS saffron_rows
FROM staging.flat_sales;
ROLLBACK;

-- ===== Afterwards: nothing changed =====
SELECT count(*) AS rows, count(DISTINCT order_id) AS orders FROM staging.flat_sales;
