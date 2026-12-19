-- 0012: HNSW vector indexes for search by meaning (book lesson 19.13, field
-- guide F4).
--
-- An HNSW index (Hierarchical Navigable Small World) is a layered map of
-- which vectors are near which, so a search can find near neighbours without
-- measuring every row. It is approximate: very fast, and it can, rarely, miss
-- a close match.
--
-- At this size it isn't used, and shouldn't be. A search first narrows to one
-- company (WHERE org_id = $1, the start of the primary key) and that company
-- has a few dozen rules, so Postgres measures each one exactly: cheaper than
-- walking the index, and never wrong. `npm run search:explain` shows the plan.
-- The index starts to matter when one company has many thousands of passages
-- (long contracts, a big catalog): then measuring every row gets slow and the
-- planner switches to the index by itself.
--
-- When it does, one thing changes. The index finds the nearest vectors of
-- ALL companies first and the company filter is applied afterwards, so a
-- company with a small share of the rows can get fewer than three results
-- (lesson 19.13's test got 3 of 5). pgvector 0.8 fixes that with
--   SELECT set_config('hnsw.iterative_scan', 'strict_order', true)
-- per transaction, which keeps scanning until enough rows pass the filter.
-- Turn it on in src/search/search.ts at that point, and rerun the question
-- set (npm run eval:retrieval) to check nothing got worse.
--
-- vector_cosine_ops matches the <=> (cosine distance) operator the searches
-- use; an index built for another distance would never be chosen. The
-- defaults (m = 16, ef_construction = 64) are kept.
--
-- Plain CREATE INDEX, not CONCURRENTLY: migrations run in a transaction, and
-- these tables are small. On a large live table, build it CONCURRENTLY
-- outside a transaction instead, so writes aren't blocked while it builds.

CREATE INDEX policy_passages_embedding_hnsw
  ON public.policy_passages USING hnsw (embedding vector_cosine_ops);

CREATE INDEX products_description_embedding_hnsw
  ON public.products USING hnsw (description_embedding vector_cosine_ops);
