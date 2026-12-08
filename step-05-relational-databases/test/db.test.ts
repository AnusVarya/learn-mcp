import { describe, expect, it } from "vitest";
import { readOnly } from "../src/db/client";

// These run against the run's real Postgres database (see scripts/test.ts),
// which the migrations have already set up.

describe("readOnly", () => {
  it("runs queries inside a read-only transaction with a statement timeout", async () => {
    const settings = await readOnly(async (db) => {
      const { rows } = await db.query<{ read_only: string; timeout: string }>(
        "SELECT current_setting('transaction_read_only') AS read_only, current_setting('statement_timeout') AS timeout",
      );
      return rows[0];
    });
    expect(settings).toEqual({ read_only: "on", timeout: "5s" });
  });

  it("refuses any write, even one in our own SQL", async () => {
    const write = readOnly((db) =>
      db.query("INSERT INTO public.schema_migrations (version, name, checksum) VALUES ('9999', 'x', 'x')"),
    );
    // 25006: read_only_sql_transaction.
    await expect(write).rejects.toMatchObject({ code: "25006" });
  });

  it("passes values as parameters, never pasted into the SQL", async () => {
    const tricky = "x'; DROP TABLE public.schema_migrations; --";
    const echoed = await readOnly(async (db) => (await db.query<{ v: string }>("SELECT $1::text AS v", [tricky])).rows[0]?.v);
    expect(echoed).toBe(tricky);
  });

  it("gives each of 20 concurrent calls its own connection and its own answer", async () => {
    // Each call opens and closes its own connection, because a Worker can't
    // share one across requests. Nothing is kept in memory between them.
    const answers = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        readOnly(async (db) => (await db.query<{ n: number }>("SELECT $1::int AS n", [i])).rows[0]?.n),
      ),
    );
    expect(answers).toEqual(Array.from({ length: 20 }, (_, i) => i));
  });

  it("can see the migrations table the test run created", async () => {
    const exists = await readOnly(
      async (db) => (await db.query<{ t: string | null }>("SELECT to_regclass('public.schema_migrations')::text AS t")).rows[0]?.t,
    );
    expect(exists).toBe("schema_migrations");
  });
});
