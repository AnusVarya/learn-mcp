import type { Db } from "../db/client";

// Search by meaning, inside the caller's forTenant transaction (company set,
// read-only). Each query also names the company itself (WHERE org_id = $1),
// so test/query-check.test.ts can prove it keeps to the company even with
// row-level security out of the way: two guards, as in every other tool.
//
// Similarity is 1 - cosine distance: 1 means pointing the same way, 0 means
// unrelated. ORDER BY the distance itself (not the similarity alias), so a
// vector index can serve it once the table is big enough to have one
// (lesson 19.13).
//
// Type imports only: npm run eval:retrieval (scripts/, plain Node.js) runs
// these same queries, and Node can't follow an import without its .ts
// extension. So the model names below are written out; they must match
// TEST_MODEL and WORKERS_AI_MODEL in embeddings.ts (test/embeddings.test.ts
// checks they do).

/** pgvector's text form, '[0.1,0.2,...]', sent as a parameter and cast with ::vector. */
const vectorLiteral = (vector: readonly number[]) => `[${vector.join(",")}]`;

/**
 * The lowest similarity a search accepts, per model: below it the tool
 * abstains instead of offering the nearest wrong passage (lesson 19.15).
 *   test-lexicon-v1  0.3, the book's value for the stand-in (field guide F4).
 *   bge-m3           0.5, the book's starting point; instruction 7 sets it
 *                    from the question set, with the measured numbers here.
 */
export const THRESHOLDS: Readonly<Record<string, number>> = {
  "test-lexicon-v1": 0.3,
  "@cf/baai/bge-m3": 0.5,
};

export function thresholdFor(model: string): number {
  const threshold = THRESHOLDS[model];
  if (threshold === undefined) throw new Error(`No search threshold is set for the model ${model}.`);
  return threshold;
}

/** How many passages search_sales_policy returns at most. */
export const POLICY_RESULTS = 3;

export type PolicyMatch = {
  document_id: string;
  document_title: string;
  source: string;
  line: number;
  text: string;
  similarity: number;
};

/** The nearest passages of the company's policies, embedded with `model`. */
export const POLICY_SEARCH_SQL = `
  SELECT p.document_id, d.title AS document_title, d.source, p.line, p.content AS text,
         round((1 - (p.embedding <=> $2::vector))::numeric, 3)::float8 AS similarity
  FROM policy_passages AS p
  JOIN policy_documents AS d ON d.org_id = p.org_id AND d.document_id = p.document_id
  WHERE p.org_id = $1 AND p.embedding_model = $3
  ORDER BY p.embedding <=> $2::vector, p.document_id, p.line
  LIMIT $4`;

export async function searchPolicies(db: Db, orgId: string, question: readonly number[], model: string): Promise<PolicyMatch[]> {
  const { rows } = await db.query<PolicyMatch>(POLICY_SEARCH_SQL, [orgId, vectorLiteral(question), model, POLICY_RESULTS]);
  return rows;
}

export type ProductMatch = {
  name: string;
  category: string;
  list_price: number;
  description: string;
  similarity: number;
};

/** The company's products nearest in meaning, by their descriptions' embeddings from `model`. */
export const PRODUCT_SEARCH_SQL = `
  SELECT p.name, c.name AS category, p.list_price::float8 AS list_price, p.description,
         round((1 - (p.description_embedding <=> $2::vector))::numeric, 3)::float8 AS similarity
  FROM products AS p
  JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
  WHERE p.org_id = $1 AND p.description_embedding_model = $3
  ORDER BY p.description_embedding <=> $2::vector, p.name
  LIMIT $4`;

export async function searchProducts(
  db: Db,
  orgId: string,
  need: readonly number[],
  model: string,
  limit: number,
): Promise<ProductMatch[]> {
  const { rows } = await db.query<ProductMatch>(PRODUCT_SEARCH_SQL, [orgId, vectorLiteral(need), model, limit]);
  return rows;
}

/**
 * Which models the company's stored embeddings come from, when a search found
 * nothing for the current one: none at all (nothing loaded yet), or another
 * model (loaded before a model change, so it must be embedded again).
 */
export async function storedModels(db: Db, orgId: string, table: "policy_passages" | "products"): Promise<string[]> {
  const sql =
    table === "policy_passages"
      ? "SELECT DISTINCT embedding_model AS model FROM policy_passages WHERE org_id = $1 ORDER BY 1"
      : `SELECT DISTINCT description_embedding_model AS model FROM products
         WHERE org_id = $1 AND description_embedding_model IS NOT NULL ORDER BY 1`;
  const { rows } = await db.query<{ model: string }>(sql, [orgId]);
  return rows.map((r) => r.model);
}
