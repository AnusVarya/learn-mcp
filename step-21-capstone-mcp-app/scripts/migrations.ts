import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { Client } from "pg";

// A small migration runner for the Neon business database. It runs in
// Node.js on your machine (npm run db:migrate), never in the Worker.
//
// Why our own, about 100 lines, instead of a library such as node-pg-migrate
// or an ORM's migration tool: the migrations stay plain SQL files, which is
// what this step teaches; you can read every line of what changes your
// database; and there's no extra dependency. (`wrangler d1 migrations` only
// works with D1.) In step 7 the same runner loops over every tenant database.
//
// The rules it enforces:
// - Files are named NNNN_description.sql and run in number order, once each.
// - Each file runs in its own transaction together with its row in
//   schema_migrations, so a file is either applied completely or not at all.
//   So a file must not contain BEGIN or COMMIT itself.
// - An applied file must never change. Its SHA-256 checksum is recorded, and
//   the runner stops if the file on disk no longer matches: to change the
//   schema again, add a new file.
// - Two runs can't apply migrations at the same time (an advisory lock).
// - From 0008, row-level security applies to the owner too, and the runner
//   sets no company: a migration that changes business rows must set
//   app.tenant_id itself for each company it touches.

export const MIGRATIONS_DIR = new URL("../db/migrations/", import.meta.url);

const FILE_NAME = /^(\d{4})_[a-z0-9_]+\.sql$/;

// Any fixed number works; it only has to be the same for every run, so that
// runs wait for each other. pg_advisory_lock takes a 64-bit integer.
const LOCK_KEY = 2026_05_05;

export type Migration = { version: string; name: string; sql: string; checksum: string };

export type MigrateResult = {
  /** Versions applied by this run, in order. */
  applied: string[];
  /** Versions that would be applied (with `statusOnly`) or were applied. */
  pending: string[];
};

/** Reads db/migrations/, checking the names and numbering before anything runs. */
export async function readMigrations(dir: URL = MIGRATIONS_DIR): Promise<Migration[]> {
  const names = (await readdir(dir)).filter((name) => name.endsWith(".sql")).sort();
  const migrations: Migration[] = [];
  for (const name of names) {
    const match = FILE_NAME.exec(name);
    if (!match) {
      throw new Error(`Migration file '${name}' must be named NNNN_description.sql (lowercase, underscores).`);
    }
    const version = match[1] as string;
    const expected = String(migrations.length + 1).padStart(4, "0");
    if (version !== expected) {
      throw new Error(`Migration '${name}' should be number ${expected}: numbers start at 0001 with no gaps or repeats.`);
    }
    const sql = await readFile(new URL(name, dir), "utf8");
    // Hash the text with Windows line endings turned into Unix ones, so a Git
    // checkout on Windows (CRLF) and one on Linux (LF) give the same checksum.
    const checksum = createHash("sha256").update(sql.replaceAll("\r\n", "\n")).digest("hex");
    migrations.push({ version, name, sql, checksum });
  }
  return migrations;
}

/** Host and database only, so a log never shows the password in the URL. */
export function describeTarget(connectionString: string): string {
  const url = new URL(connectionString);
  return `${url.host}${url.pathname}`;
}

/**
 * Applies every pending migration to the database at `connectionString`, or
 * with `statusOnly`, only reports what is pending. Use Neon's *direct*
 * connection string here, not the pooled one: the advisory lock belongs to a
 * database session, and the pooler may hand each statement a different one.
 */
export async function migrate(
  connectionString: string,
  options: { statusOnly?: boolean; log?: (line: string) => void; dir?: URL } = {},
): Promise<MigrateResult> {
  const log = options.log ?? console.log;
  const migrations = await readMigrations(options.dir);

  const client = new Client({ connectionString });
  client.on("error", (error) => log(`Postgres connection error: ${error.message}`));
  await client.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS public.schema_migrations (
          version    text PRIMARY KEY,
          name       text NOT NULL,
          checksum   text NOT NULL,
          applied_at timestamptz NOT NULL DEFAULT now()
        )`);
      const { rows } = await client.query<{ version: string; name: string; checksum: string }>(
        "SELECT version, name, checksum FROM public.schema_migrations ORDER BY version",
      );

      // What the database has applied must still match the files exactly.
      const onDisk = new Map(migrations.map((m) => [m.version, m]));
      for (const row of rows) {
        const file = onDisk.get(row.version);
        if (!file) {
          throw new Error(`The database has applied ${row.name}, but that file is missing from db/migrations/.`);
        }
        if (file.checksum !== row.checksum) {
          throw new Error(
            `${file.name} has changed since it was applied. Applied migrations must never change: ` +
              "undo the edit and put the change in a new migration file.",
          );
        }
      }

      const done = new Set(rows.map((row) => row.version));
      const pending = migrations.filter((m) => !done.has(m.version));
      if (options.statusOnly || pending.length === 0) {
        return { applied: [], pending: pending.map((m) => m.version) };
      }

      const applied: string[] = [];
      for (const migration of pending) {
        log(`Applying ${migration.name}`);
        try {
          await client.query("BEGIN");
          await client.query(migration.sql);
          await client.query("INSERT INTO public.schema_migrations (version, name, checksum) VALUES ($1, $2, $3)", [
            migration.version,
            migration.name,
            migration.checksum,
          ]);
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK").catch(() => {});
          // Stop at the first failure: later files may depend on this one.
          throw new Error(`${migration.name} failed and was rolled back: ${(error as Error).message}`, { cause: error });
        }
        applied.push(migration.version);
      }
      return { applied, pending: pending.map((m) => m.version) };
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => {});
    }
  } finally {
    await client.end().catch(() => {});
  }
}
