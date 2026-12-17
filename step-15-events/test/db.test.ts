import { describe, expect, it } from "vitest";
import { type Db, forTenant } from "../src/db/client";

const someCompany = { orgId: "org-test", database: "HYPERDRIVE" } as const;
const readOnly = <T>(work: (db: Db) => Promise<T>) => forTenant(someCompany, work);

// These run against the run's real Postgres database (see scripts/test.ts),
// which the migrations have already set up, through the Worker's HYPERDRIVE
// binding.

describe("forTenant", () => {
  it("connects through HYPERDRIVE as the connector role, to the test run's database", async () => {
    const who = await readOnly(async (db) => (await db.query<{ role: string }>("SELECT current_user AS role")).rows[0]?.role);
    // Logging in as stockroom_app at all also proves it's this run's
    // database: scripts/test.ts gave the role a random password on this
    // database only, so it can't open your dev or production branch.
    expect(who).toBe("stockroom_app");
  });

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
    // orders is a table the connector role *may* insert into (for
    // create_order), so only the read-only transaction can stop this.
    const write = readOnly((db) =>
      db.query("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ('x', 'SO-0', 1, '2026-12-08')"),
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

  it("sets the company for this transaction only, from its argument", async () => {
    const inside = await forTenant(
      { orgId: "karachi-foods", database: "HYPERDRIVE" },
      async (db) => (await db.query<{ t: string }>("SELECT current_setting('app.tenant_id', true) AS t")).rows[0]?.t,
    );
    expect(inside).toBe("karachi-foods");
    // Every call is its own transaction on its own connection: twenty at once,
    // each for a different company, each sees only its own.
    const seen = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        forTenant({ orgId: `company-${i}`, database: "HYPERDRIVE" }, async (db) => (await db.query<{ t: string }>("SELECT current_setting('app.tenant_id', true) AS t")).rows[0]?.t),
      ),
    );
    expect(seen).toEqual(Array.from({ length: 20 }, (_, i) => `company-${i}`));
  });

  it("refuses to run without a company", async () => {
    await expect(forTenant({ orgId: "", database: "HYPERDRIVE" }, async () => 1)).rejects.toThrow("verified token");
  });

  it("writes only when asked to", async () => {
    const writable = await forTenant(
      someCompany,
      async (db) => (await db.query<{ ro: string }>("SELECT current_setting('transaction_read_only') AS ro")).rows[0]?.ro,
      { write: true },
    );
    expect(writable).toBe("off");
  });

  it("can't read the migration runner's own table", async () => {
    // 42501: insufficient_privilege. The connector role has no grant on it.
    const read = readOnly((db) => db.query("SELECT * FROM public.schema_migrations"));
    await expect(read).rejects.toMatchObject({ code: "42501" });
  });
});
