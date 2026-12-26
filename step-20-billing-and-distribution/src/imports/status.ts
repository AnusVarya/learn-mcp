import type { Db } from "../db/client";

// What get_import_status reads (step 12): an import's totals, counted from
// import_rows at the moment of asking, and a page of its failed rows. Every
// query names both the company and the user who started the import, so a
// person only ever sees their own imports, inside their own company (and
// row-level security keeps it to the company even if a query forgot).

export type ImportSummary = {
  import_id: string;
  status: "queued" | "running" | "done" | "refused" | "failed";
  status_reason: string | null;
  total_rows: number;
  total_orders: number;
  rows_created: number;
  rows_failed: number;
  orders_created: number;
  created_at: Date;
  finished_at: Date | null;
};

/** The caller's imports, newest first: one by ID, or their latest few. */
export async function findOwnImports(
  db: Db,
  orgId: string,
  userId: string,
  importId: string | null,
  limit: number,
): Promise<ImportSummary[]> {
  const { rows } = await db.query<ImportSummary>(
    `SELECT i.import_id::text, i.status, i.status_reason, i.total_rows, i.total_orders, i.created_at, i.finished_at,
            count(r.row_number) FILTER (WHERE r.outcome = 'created')::int AS rows_created,
            count(r.row_number) FILTER (WHERE r.outcome = 'failed')::int AS rows_failed,
            count(DISTINCT r.order_id)::int AS orders_created
     FROM imports AS i
     LEFT JOIN import_rows AS r ON r.org_id = i.org_id AND r.import_id = i.import_id
     WHERE i.org_id = $1 AND i.created_by = $2 AND ($3::uuid IS NULL OR i.import_id = $3::uuid)
     GROUP BY i.org_id, i.import_id
     ORDER BY i.created_at DESC
     LIMIT $4`,
    [orgId, userId, importId, limit],
  );
  return rows;
}

/** Up to `limit` failed rows after `afterRow`, in row order, with how many more come after them. */
export async function failedRows(
  db: Db,
  orgId: string,
  importId: string,
  afterRow: number,
  limit: number,
): Promise<{ page: Array<{ row: number; reason: string }>; more: number }> {
  const { rows: page } = await db.query<{ row: number; reason: string }>(
    `SELECT row_number AS row, reason FROM import_rows
     WHERE org_id = $1 AND import_id = $2 AND outcome = 'failed' AND row_number > $3
     ORDER BY row_number
     LIMIT $4`,
    [orgId, importId, afterRow, limit],
  );
  const { rows: rest } = await db.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM import_rows WHERE org_id = $1 AND import_id = $2 AND outcome = 'failed' AND row_number > $3",
    [orgId, importId, page.at(-1)?.row ?? afterRow],
  );
  return { page, more: page.length < limit ? 0 : rest[0]!.n };
}
