-- 0007: an index for paging through a company's orders by date.
--
-- list_orders shows a company's orders newest first and pages with a cursor:
-- "the next 20 orders older than (this date, this order number)". This index
-- holds the orders in exactly that order within each company, so each page
-- is a short walk along the index from where the last one stopped, however
-- many orders the company has. Without it, Postgres would sort all of the
-- company's orders for every page.
CREATE INDEX orders_by_date_idx ON orders (org_id, order_date DESC, order_id DESC);
