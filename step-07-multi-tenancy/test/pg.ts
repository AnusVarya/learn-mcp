import { env } from "cloudflare:workers";
import { Client } from "pg";
import { setTenant } from "../scripts/seed-demo";

/**
 * Runs `work` on a connection of its own, inside a transaction that is
 * always rolled back, so a test can insert, update or delete and leave the
 * run's database exactly as it found it. Only tests do this: the server
 * itself goes through src/db/client.ts.
 *
 * `as` picks the role: "owner" (the default) for planting rows and testing
 * constraints, "connector" for checking what stockroom_app may and may not do,
 * without the Worker's read-only transaction in the way.
 */
export async function inRolledBackTransaction<T>(
  work: (db: Client) => Promise<T>,
  as: "owner" | "connector" = "owner",
  database: "shared" | "enterprise" = "shared",
): Promise<T> {
  const urls = {
    shared: { owner: env.TEST_OWNER_DATABASE_URL, connector: env.TEST_CONNECTOR_DATABASE_URL },
    enterprise: { owner: env.TEST_ENTERPRISE_OWNER_DATABASE_URL, connector: env.TEST_ENTERPRISE_CONNECTOR_DATABASE_URL },
  };
  const connectionString = urls[database][as];
  const client = new Client({ connectionString, connectionTimeoutMillis: 10_000 });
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
 * Runs `work` as the owner role acting for one company, and keeps what it
 * does (commits). For setting up a company a test file owns. Row-level
 * security applies to the owner too (migration 0008), so the company is set
 * first, exactly as the seed script does.
 */
export async function asOwnerFor<T>(
  orgId: string,
  work: (db: Client) => Promise<T>,
  database: "shared" | "enterprise" = "shared",
): Promise<T> {
  const connectionString = database === "shared" ? env.TEST_OWNER_DATABASE_URL : env.TEST_ENTERPRISE_OWNER_DATABASE_URL;
  const db = new Client({ connectionString, connectionTimeoutMillis: 10_000 });
  db.on("error", () => {});
  await db.connect();
  try {
    await db.query("BEGIN");
    await setTenant(db, orgId);
    const result = await work(db);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await db.end().catch(() => {});
  }
}

export { setTenant };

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
