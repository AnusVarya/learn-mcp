-- 0011: search by meaning with pgvector (step 8; book lessons 19.13 to 19.16).
--
-- Each company's sales policies are split into passages, one per numbered
-- rule, and each passage is stored with an embedding: 1,024 numbers from the
-- bge-m3 model (field guide F4) that put rules with similar meanings close
-- together. A search embeds the question with the same model and returns the
-- nearest passages, each citing its document and line.
--
-- The rules are the ones every business table already follows:
--   - the company is in every key, and in every row next to its vector, so a
--     search narrows to the company first (lesson 19.13: a separate vectors
--     table joined after the search returned other companies' candidates and
--     too few rows);
--   - row-level security is enabled and forced, with the same tenant_isolation
--     policy as 0008, so a search can only ever see the company set for its
--     transaction;
--   - like every migration, this runs in every tenant database (npm run
--     db:migrate:all), so a dedicated company's passages live in its own
--     database.
--
-- No vector index yet: at a dozen passages per company Postgres measures
-- every row exactly. Instruction 8 checks that with EXPLAIN and adds one.

-- pgvector: the vector type, the distance operators and the vector indexes.
CREATE EXTENSION IF NOT EXISTS vector;

-- Migration 0008 stopped new functions being executable by every role, and
-- pgvector's functions are new functions. A search needs exactly one of them:
-- cosine_distance, behind the <=> operator. Grant that one, and no other.
DO $$
BEGIN
  IF NOT has_function_privilege('stockroom_app', 'cosine_distance(vector, vector)', 'EXECUTE') THEN
    GRANT EXECUTE ON FUNCTION cosine_distance(vector, vector) TO stockroom_app;
  END IF;
END
$$;

-- One row per policy document a company has. document_id is a short name
-- such as 'discounts', so a citation reads like "Discounts, line 4".
CREATE TABLE public.policy_documents (
  org_id      text NOT NULL CHECK (org_id <> ''),
  document_id text NOT NULL CHECK (document_id ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(document_id) <= 64),
  title       text NOT NULL CHECK (btrim(title) <> '' AND length(title) <= 200),
  -- Where the text came from, so a person can open it: a file such as
  -- policies/<company>/discounts.md, or 'add_policy_document'.
  source      text NOT NULL CHECK (btrim(source) <> '' AND length(source) <= 300),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  -- Who loaded this version: a user ID, or the embed script.
  updated_by  text NOT NULL CHECK (btrim(updated_by) <> ''),
  PRIMARY KEY (org_id, document_id)
);

-- One row per rule. `line` is the rule's line number in the document's text,
-- counting every line (title and blank lines too), so the citation points at
-- the line a person sees when they open the file.
CREATE TABLE public.policy_passages (
  org_id          text NOT NULL CHECK (org_id <> ''),
  document_id     text NOT NULL,
  line            integer NOT NULL CHECK (line >= 1),
  content         text NOT NULL CHECK (btrim(content) <> '' AND length(content) <= 2000),
  -- A fingerprint of the text, and of the text that was embedded. If someone
  -- edits a rule and doesn't embed it again, the two differ and the CHECK
  -- refuses the change (error 23514): a stale embedding never gets stored.
  -- md5 because Postgres allows it in a generated column (it depends only on
  -- the text); it detects edits here, it isn't a security hash.
  content_md5     text GENERATED ALWAYS AS (md5(content)) STORED,
  embedded_md5    text NOT NULL,
  -- Which model made the embedding. Vectors from different models can't be
  -- compared, so a search only compares rows from the model it embedded the
  -- question with.
  embedding_model text NOT NULL CHECK (btrim(embedding_model) <> ''),
  embedding       vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id) REFERENCES public.policy_documents (org_id, document_id) ON DELETE CASCADE,
  CONSTRAINT embedding_matches_content CHECK (embedded_md5 = content_md5)
);

-- Products get a description, so they can be found by meaning ("something for
-- a shop with no fridge"). The embedding columns stay empty until npm run
-- embed fills them, and are either all empty or all filled, for the current
-- text.
ALTER TABLE public.products
  ADD COLUMN description text CHECK (description IS NULL OR (btrim(description) <> '' AND length(description) <= 500)),
  ADD COLUMN description_md5 text GENERATED ALWAYS AS (md5(description)) STORED,
  ADD COLUMN description_embedded_md5 text,
  ADD COLUMN description_embedding_model text,
  ADD COLUMN description_embedding vector(1024),
  ADD CONSTRAINT description_embedding_matches CHECK (
    (description_embedding IS NULL AND description_embedding_model IS NULL AND description_embedded_md5 IS NULL)
    OR (description_embedding IS NOT NULL AND description_embedding_model IS NOT NULL
        AND description_embedded_md5 = description_md5)
  );

-- Row-level security exactly as in 0008: enabled, forced (the owner too), one
-- policy for every role, USING and WITH CHECK on the company set for the
-- transaction. No company set means no rows: it fails closed.
ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.policy_documents AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.policy_passages AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- TRUNCATE skips row-level security (0008), so nobody gets it. 0008's default
-- privileges should already have taken it; this says so for these tables.
DO $$
BEGIN
  EXECUTE format('REVOKE TRUNCATE ON public.policy_documents, public.policy_passages FROM PUBLIC, stockroom_app, %I', current_user);
END
$$;

-- What the connector may do, and nothing more:
--   search:              SELECT on both tables;
--   add_policy_document: insert or update the document row, and replace its
--                        passages (DELETE the old ones, INSERT the new ones),
--                        all for the company set for the transaction.
-- Products: nothing new. Only npm run embed, as the owner, writes
-- descriptions' embeddings.
GRANT SELECT, INSERT, UPDATE ON public.policy_documents TO stockroom_app;
GRANT SELECT, INSERT, DELETE ON public.policy_passages TO stockroom_app;

COMMENT ON TABLE public.policy_documents IS 'Each company''s sales policy documents (discounts, returns, credit terms), one row per document.';
COMMENT ON TABLE public.policy_passages IS 'One row per rule of a policy document, with its line number and its bge-m3 embedding, for search by meaning.';
COMMENT ON COLUMN public.products.description IS 'One plain sentence about the product, searched by meaning by find_products.';

-- The demo company's descriptions, one sentence per sample product. Every
-- other company gets them when it is seeded (scripts/seed-demo.ts copies the
-- demo company's products). Row-level security applies to the owner too, so
-- set the company first, for this transaction only.
SELECT set_config('app.tenant_id', 'demo-company', true);

UPDATE public.products AS p
SET description = d.description
FROM (VALUES
  ('Banaspati Ghee 1kg', 'Vegetable ghee in a 1 kg tin for everyday frying and for parathas and halwa.'),
  ('Basmati Rice 5kg', 'Long-grain aged basmati rice in a 5 kg bag, for biryani, pulao and plain boiled rice.'),
  ('Biryani Masala 50g x12', 'A carton of twelve 50 g packets of ready-mixed biryani spice, one packet per pot.'),
  ('Black Tea 950g', 'Strong loose black tea in a 950 g pack, brewed with milk for doodh patti and chai.'),
  ('Canola Oil 3L', 'Light canola cooking oil in a 3 litre bottle, low in saturated fat, for frying and cooking.'),
  ('Chakki Atta 10kg', 'Stone-ground whole-wheat flour in a 10 kg bag for rotis and chapatis.'),
  ('Dishwash Bar x24', 'A box of twenty-four lemon dishwashing bars for washing pots, pans and plates by hand.'),
  ('Glucose Biscuits x48', 'A carton of forty-eight small packs of glucose biscuits, a cheap snack with tea.'),
  ('Laundry Powder 1kg', 'Washing powder in a 1 kg pack for hand washing and washing machines.'),
  ('Mango Juice 1L x12', 'Twelve 1 litre cartons of mango juice that keep without a fridge until opened.'),
  ('Mineral Water 1.5L x6', 'A pack of six 1.5 litre bottles of drinking water.'),
  ('Red Chilli Powder 400g', 'Ground red chilli in a 400 g pack for heat and colour in curries.'),
  ('Red Lentils 1kg', 'Split red lentils (masoor daal) in a 1 kg pack that cook soft in about twenty minutes.'),
  ('Saffron 1g', 'One gram of pure saffron threads, a costly spice for colour and aroma in rice and desserts.'),
  ('Salted Crisps x24', 'A carton of twenty-four packets of salted potato crisps for snack counters.'),
  ('Sella Rice 10kg', 'Parboiled sella rice in a 10 kg bag whose grains stay separate, for restaurants and large pots.'),
  ('Sunflower Oil 5L', 'Sunflower cooking oil in a 5 litre can for deep frying and everyday cooking.'),
  ('Turmeric Powder 400g', 'Ground turmeric (haldi) in a 400 g pack for the yellow colour in daal and curries.')
) AS d (name, description)
WHERE p.org_id = 'demo-company' AND p.name = d.name;

-- Every demo product must have a description: a product added to the demo
-- data later fails this migration on a new database until it gets one here.
DO $$
DECLARE
  missing text;
BEGIN
  SELECT string_agg(name, ', ' ORDER BY name) INTO missing
  FROM public.products WHERE org_id = 'demo-company' AND description IS NULL;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'These demo products have no description in 0011: %', missing;
  END IF;
END
$$;
