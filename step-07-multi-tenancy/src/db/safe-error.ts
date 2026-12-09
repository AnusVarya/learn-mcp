// What may be written to the logs about a database error (book lesson 19.10:
// keep rows out of logs and errors).
//
// A Postgres error carries row data: `detail` can read "Key (org_id, email)=
// (karachi-foods, orders@gulshanmart.pk) already exists" or "Failing row
// contains (...)", and some messages quote the value that failed. Workers
// Logs are read by people who may not see that company's data, and kept for
// days. So we log the error's kind and where it happened, never its message
// or detail: the code (23505, 42501, ...) and the table, column and
// constraint names are enough to find the bug.
//
// Errors that aren't from Postgres (a dropped connection, a timeout) carry no
// rows, so their name and message are kept.

type PgErrorFields = {
  code?: unknown;
  severity?: unknown;
  schema?: unknown;
  table?: unknown;
  column?: unknown;
  constraint?: unknown;
  routine?: unknown;
};

/** A Postgres SQLSTATE: five digits or capital letters. */
const SQLSTATE = /^[0-9A-Z]{5}$/;

export function safeErrorFields(error: unknown): Record<string, string> {
  if (typeof error !== "object" || error === null) return { error: typeof error };
  const pg = error as PgErrorFields;
  if (typeof pg.code === "string" && SQLSTATE.test(pg.code)) {
    const fields: Record<string, string> = { kind: "postgres", code: pg.code };
    for (const key of ["severity", "schema", "table", "column", "constraint", "routine"] as const) {
      if (typeof pg[key] === "string") fields[key] = pg[key];
    }
    return fields;
  }
  const { name, message } = error as { name?: unknown; message?: unknown };
  return { kind: "other", name: String(name ?? "Error"), message: String(message ?? "") };
}

/** console.error, but with only the safe fields of the error. */
export function logSafely(what: string, error: unknown): void {
  console.error(what, safeErrorFields(error));
}
