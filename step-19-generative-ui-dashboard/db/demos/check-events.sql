-- Step 15: what happened to a company's latest events. It only reads.
--   npm run db:sql -- db/demos/check-events.sql <orgId>
-- with MIGRATE_DATABASE_URL in .env on the branch the server uses: step-19 for
-- the deployed one, step-19-dev for npm run dev.

-- published_at is empty until the event has been offered to every subscriber.
-- Empty for more than a few seconds means the queue didn't get the message: the
-- hourly sweep will publish it.
SELECT e.seq, e.name, e.subject, e.data->>'total' AS total, e.occurred_at, e.published_at
FROM public.events AS e
ORDER BY e.seq DESC
LIMIT 10;
