import type { Db } from "../db/client";
import type { TenantContext } from "../tenant/context";
import type { ImportPlan } from "./plan";

// The imports table (migration 0014), as the producer uses it. Every query
// runs inside forTenant, so row-level security keeps it to the caller's
// company, and every query also names org_id itself.

/** Records a new import as queued, before any message is sent. */
export async function recordImport(
  db: Db,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  importId: string,
  plan: ImportPlan,
): Promise<void> {
  await db.query(
    `INSERT INTO imports (org_id, import_id, created_by, status, total_rows, total_orders, message_count)
     VALUES ($1, $2, $3, 'queued', $4, $5, $6)`,
    [tenant.orgId, importId, tenant.userId, plan.totalRows, plan.totalOrders, plan.batches.length],
  );
}

/**
 * Marks an import failed with a reason the user can read. Only one that
 * hasn't finished: a done or refused import keeps its status.
 */
export async function markImportFailed(db: Db, orgId: string, importId: string, reason: string): Promise<void> {
  await db.query(
    `UPDATE imports SET status = 'failed', status_reason = $3, finished_at = now()
     WHERE org_id = $1 AND import_id = $2 AND status IN ('queued', 'running')`,
    [orgId, importId, reason],
  );
}

// ---- The consumer's side (step 12, instruction 5) ----

/** Reasons are stored for the user to read, at most 500 characters (migration 0014). */
export function reasonText(text: string): string {
  return text.length <= 500 ? text : `${text.slice(0, 497)}...`;
}

export type ImportRecord = { status: "queued" | "running" | "done" | "refused" | "failed"; created_by: string; total_rows: number; created_at: Date };

/** The import, if this company has one with this ID. Row-level security hides every other company's. */
export async function findImport(db: Db, orgId: string, importId: string): Promise<ImportRecord | null> {
  const { rows } = await db.query<ImportRecord>(
    "SELECT status, created_by, total_rows, created_at FROM imports WHERE org_id = $1 AND import_id = $2",
    [orgId, importId],
  );
  return rows[0] ?? null;
}

/** queued becomes running when the consumer first gets to it. */
export async function markImportRunning(db: Db, orgId: string, importId: string): Promise<void> {
  await db.query("UPDATE imports SET status = 'running' WHERE org_id = $1 AND import_id = $2 AND status = 'queued'", [orgId, importId]);
}

/** Stops an unfinished import because its owner may no longer import. Later messages see it and write nothing. */
export async function markImportRefused(db: Db, orgId: string, importId: string, reason: string): Promise<void> {
  await db.query(
    `UPDATE imports SET status = 'refused', status_reason = $3, finished_at = now()
     WHERE org_id = $1 AND import_id = $2 AND status IN ('queued', 'running')`,
    [orgId, importId, reasonText(reason)],
  );
}

/** Which of these rows already have a result (from an earlier delivery of the same message). */
export async function rowsWithResults(db: Db, orgId: string, importId: string, rowNumbers: number[]): Promise<Set<number>> {
  const { rows } = await db.query<{ row_number: number }>(
    "SELECT row_number FROM import_rows WHERE org_id = $1 AND import_id = $2 AND row_number = ANY($3::int[])",
    [orgId, importId, rowNumbers],
  );
  return new Set(rows.map((r) => r.row_number));
}

/**
 * Records an order's rows as created. A plain INSERT on purpose: if another
 * delivery of the same message recorded them first, the primary key
 * (company, import, row) refuses it with 23505, the whole transaction is
 * rolled back, and the order it just created goes with it.
 */
export async function recordCreatedRows(db: Db, orgId: string, importId: string, rowNumbers: number[], orderId: string): Promise<void> {
  await db.query(
    `INSERT INTO import_rows (org_id, import_id, row_number, outcome, order_id)
     SELECT $1, $2, r, 'created', $4 FROM unnest($3::int[]) AS r`,
    [orgId, importId, rowNumbers, orderId],
  );
}

/**
 * Records rows as failed, each with its reason. A row that already has a
 * result keeps it (ON CONFLICT DO NOTHING): a created row is never turned
 * into a failed one, and a repeat changes nothing.
 */
export async function recordFailedRows(db: Db, orgId: string, importId: string, reasons: Map<number, string>): Promise<void> {
  await db.query(
    `INSERT INTO import_rows (org_id, import_id, row_number, outcome, reason)
     SELECT $1, $2, r.row_number, 'failed', r.reason FROM unnest($3::int[], $4::text[]) AS r(row_number, reason)
     ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
    [orgId, importId, [...reasons.keys()], [...reasons.values()].map(reasonText)],
  );
}

/** done once every row has a result. Counted from import_rows, so repeats can't count twice. */
export async function finishIfComplete(db: Db, orgId: string, importId: string): Promise<void> {
  await db.query(
    `UPDATE imports AS i SET status = 'done', finished_at = now()
     WHERE i.org_id = $1 AND i.import_id = $2 AND i.status IN ('queued', 'running')
       AND (SELECT count(*) FROM import_rows AS r WHERE r.org_id = $1 AND r.import_id = $2) = i.total_rows`,
    [orgId, importId],
  );
}
