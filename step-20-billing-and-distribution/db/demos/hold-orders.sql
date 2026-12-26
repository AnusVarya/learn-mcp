-- Makes a running sales report's "read orders" step fail for a while, so you
-- can watch the Workflow retry it (step 13). Run it just before starting a report:
--   npm run db:sql -- db/demos/hold-orders.sql
-- It locks the orders table for 60 seconds and changes no data. Until then every
-- query on orders waits, and the Worker's are cancelled after 5 seconds, like a
-- database that has stopped answering. Use it only on your own step-20 branch,
-- and only while nobody else is using that server.
DO $$ BEGIN LOCK TABLE public.orders IN ACCESS EXCLUSIVE MODE; PERFORM pg_sleep(60); END $$;
