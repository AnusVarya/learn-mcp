import { env } from "cloudflare:workers";
import { Client } from "pg";

/**
 * Runs `work` on a connection of its own, inside a transaction that is
 * always rolled back, so a test can insert, update or delete and leave the
 * run's database exactly as it found it. Only tests do this: the server
 * itself reads through src/db/client.ts's readOnly.
 */
export async function inRolledBackTransaction<T>(work: (db: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.DATABASE_URL, connectionTimeoutMillis: 10_000 });
  let closing = false;
  client.on("error", (error) => {
    if (!closing) console.error("Postgres connection error", error);
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    return await work(client);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    closing = true;
    await client.end().catch(() => {});
  }
}

/**
 * Runs one statement and undoes it, returning the Postgres error code it
 * failed with, or null if it succeeded. A savepoint keeps the surrounding
 * transaction usable after a failure.
 */
export async function sqlErrorCode(db: Client, sql: string, params: unknown[] = []): Promise<string | null> {
  await db.query("SAVEPOINT attempt");
  try {
    await db.query(sql, params);
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? "unknown";
  } finally {
    await db.query("ROLLBACK TO SAVEPOINT attempt");
  }
}
