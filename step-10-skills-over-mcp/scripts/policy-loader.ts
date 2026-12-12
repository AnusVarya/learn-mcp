import type { Client } from "pg";
import { replaceDocument } from "../src/search/documents.ts";
import { type Embedder, toVectorLiteral } from "../src/search/embeddings.ts";
import { splitIntoPassages } from "../src/search/passages.ts";
import { setTenant } from "./seed-demo.ts";

// Loads one company's policies and product descriptions into the passages
// tables, embedded with one model, inside the caller's transaction (npm run
// embed commits it; the tests roll it back). Run as the owner, acting for one
// company: row-level security applies to the owner too (migration 0008), and
// every statement also names the company, in case Neon's owner bypasses it.
//
// No file reading here, so the tests can load documents from memory.

/** One document that counts, read from the company's policy folder. */
export type PolicyFile = {
  /** A short name such as "discounts": the document's ID and citation name. */
  documentId: string;
  /** Where it came from, such as policies/indus-wholesale/discounts.md. */
  source: string;
  text: string;
};

export type LoadReport = {
  documents: Array<{ documentId: string; title: string; passages: number }>;
  /** Documents loaded from files before that are no longer in the set, now deleted. */
  removed: string[];
};

/** The source of every document npm run embed loads (add_policy_document uses its own). */
const FILE_SOURCE_PREFIX = "policies/";

/**
 * Replaces the company's file-loaded policy documents with `files`: each
 * split into one passage per rule, every passage embedded, the old passages
 * of each document deleted and the new ones inserted. Documents added with
 * add_policy_document are left alone unless a file has the same ID.
 */
export async function loadCompanyPolicies(
  db: Pick<Client, "query">,
  orgId: string,
  files: readonly PolicyFile[],
  embedder: Embedder,
  updatedBy = "npm run embed",
): Promise<LoadReport> {
  await setTenant(db, orgId);

  // Split everything first, so a badly written file stops the run before any
  // embedding is paid for or any row is changed.
  const split = files.map((file) => {
    if (!file.source.startsWith(FILE_SOURCE_PREFIX)) {
      throw new Error(`${file.source}: policy files are loaded from ${FILE_SOURCE_PREFIX}<company>/.`);
    }
    try {
      return { file, document: splitIntoPassages(file.text) };
    } catch (error) {
      throw new Error(`${file.source}: ${(error as Error).message}`);
    }
  });

  // One embedding call for every rule of every document (batched inside).
  const contents = split.flatMap(({ document }) => document.passages.map((p) => p.content));
  const vectors = await embedder.embed(contents);

  const report: LoadReport = { documents: [], removed: [] };
  let next = 0;
  for (const { file, document } of split) {
    const own = vectors.slice(next, next + document.passages.length);
    next += document.passages.length;
    await replaceDocument(db, {
      orgId,
      documentId: file.documentId,
      title: document.title,
      source: file.source,
      updatedBy,
      passages: document.passages,
      vectors: own,
      model: embedder.model,
    });
    report.documents.push({ documentId: file.documentId, title: document.title, passages: document.passages.length });
  }

  // A file that no longer counts (or was deleted) mustn't keep answering
  // questions: remove the documents an earlier run loaded from files that
  // aren't in this set. Their passages go with them (ON DELETE CASCADE).
  const { rows } = await db.query<{ document_id: string }>(
    `DELETE FROM policy_documents
     WHERE org_id = $1 AND source LIKE $2 AND NOT (document_id = ANY ($3::text[]))
     RETURNING document_id`,
    [orgId, `${FILE_SOURCE_PREFIX}%`, files.map((f) => f.documentId)],
  );
  report.removed = rows.map((r) => r.document_id).sort();
  return report;
}

/**
 * Embeds the company's product descriptions that have no embedding from this
 * model yet. Returns how many it embedded. A description changed since it was
 * embedded can't exist: the CHECK in migration 0011 refuses that change.
 */
export async function embedProductDescriptions(
  db: Pick<Client, "query">,
  orgId: string,
  embedder: Embedder,
): Promise<number> {
  await setTenant(db, orgId);
  const { rows } = await db.query<{ product_id: string; description: string }>(
    `SELECT product_id::text, description FROM products
     WHERE org_id = $1 AND description IS NOT NULL
       AND (description_embedding IS NULL OR description_embedding_model <> $2)
     ORDER BY product_id`,
    [orgId, embedder.model],
  );
  if (rows.length === 0) return 0;
  const vectors = await embedder.embed(rows.map((r) => r.description));
  // `description = $3` makes sure the text embedded is still the text stored.
  const { rowCount } = await db.query(
    `UPDATE products AS p
     SET description_embedding = t.embedding::vector,
         description_embedding_model = $2,
         description_embedded_md5 = md5(t.description)
     FROM unnest($3::bigint[], $4::text[], $5::text[]) AS t (product_id, description, embedding)
     WHERE p.org_id = $1 AND p.product_id = t.product_id AND p.description = t.description`,
    [orgId, embedder.model, rows.map((r) => r.product_id), rows.map((r) => r.description), vectors.map(toVectorLiteral)],
  );
  return rowCount ?? 0;
}
