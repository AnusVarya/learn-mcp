import type { Db } from "../db/client";
import type { Passage } from "./passages";

// Replacing one policy document for one company: the same steps whether an
// admin adds it through add_policy_document (the Worker) or npm run embed
// loads it from a file (scripts/policy-loader.ts), so both stay identical.
// Runs inside the caller's transaction, with the company already set; every
// statement also names the company itself.
//
// Type imports only: scripts/ runs this file straight in Node.js, which
// can't follow an import without its .ts extension (as in databases.ts).

export type DocumentVersion = {
  orgId: string;
  documentId: string;
  title: string;
  /** Where the text came from: a policies/ file, or "add_policy_document". */
  source: string;
  /** Who loaded this version: a user ID, or the embed script. */
  updatedBy: string;
  passages: readonly Passage[];
  /** One embedding per passage, in the same order, all from `model`. */
  vectors: readonly number[][];
  model: string;
};

/** The document as it was before, if there was one. */
export type Replaced = { previousPassages: number; previousSource: string | null };

export async function replaceDocument(db: Db, version: DocumentVersion): Promise<Replaced> {
  if (version.vectors.length !== version.passages.length) {
    throw new Error(`${version.passages.length} passages but ${version.vectors.length} embeddings.`);
  }
  const before = await db.query<{ source: string; passages: number }>(
    `SELECT d.source, (SELECT count(*)::int FROM policy_passages AS p
                        WHERE p.org_id = d.org_id AND p.document_id = d.document_id) AS passages
     FROM policy_documents AS d WHERE d.org_id = $1 AND d.document_id = $2`,
    [version.orgId, version.documentId],
  );

  await db.query(
    `INSERT INTO policy_documents (org_id, document_id, title, source, updated_by)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id, document_id)
     DO UPDATE SET title = EXCLUDED.title, source = EXCLUDED.source, updated_at = now(), updated_by = EXCLUDED.updated_by`,
    [version.orgId, version.documentId, version.title, version.source, version.updatedBy],
  );
  await db.query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2", [version.orgId, version.documentId]);
  // embedded_md5 is the md5 of the very text that was embedded, so the CHECK
  // in migration 0011 holds, and fails if the two ever differ.
  await db.query(
    `INSERT INTO policy_passages (org_id, document_id, line, content, embedded_md5, embedding_model, embedding)
     SELECT $1, $2, t.line, t.content, md5(t.content), $3, t.embedding::vector
     FROM unnest($4::int[], $5::text[], $6::text[]) AS t (line, content, embedding)`,
    [
      version.orgId,
      version.documentId,
      version.model,
      version.passages.map((p) => p.line),
      version.passages.map((p) => p.content),
      version.vectors.map((v) => `[${v.join(",")}]`), // pgvector's text form
    ],
  );
  return { previousPassages: before.rows[0]?.passages ?? 0, previousSource: before.rows[0]?.source ?? null };
}
