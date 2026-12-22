import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db/client";
import { getCompanySettings } from "../../src/company/settings";
import { companyObjectName, tenantKey, tenantObjectName } from "../../src/tenant/keys";
import { probeTables, writeForOtherCompany } from "../matrix";
import { inRolledBackTransaction, setTenant } from "../pg";
import { type Tenants, twoTenants } from "./fixtures";

// The cross-tenant suite, part 2: below the tools. As company A, through the
// Worker's own database role (stockroom_app), in both databases: queries with
// their WHERE clause removed, guessed order IDs, a write for B, and B's row
// in the tenants catalog. Then the KV keys. The database's guard (row-level
// security) must hold even when the query forgets the company.

let t: Tenants;
beforeAll(async () => {
  t = await twoTenants("xt-data");
});

type Db = "shared" | "enterprise";
const DATABASES: Db[] = ["shared", "enterprise"];

/** Runs `work` as stockroom_app in `database`, with company A set for the transaction. */
const asA = <T>(database: Db, work: (db: Client) => Promise<T>) =>
  inRolledBackTransaction(
    async (db) => {
      await setTenant(db, t.a.orgId);
      return work(db);
    },
    "connector",
    database,
  );

describe("a query with its WHERE clause removed", () => {
  it.each(DATABASES)("returns only A's orders in the %s database", async (database) => {
    const rows = await asA(database, async (db) => (await db.query<{ org_id: string; order_id: string }>("SELECT org_id, order_id FROM orders")).rows);
    expect(rows.filter((row) => row.org_id !== t.a.orgId)).toEqual([]);
    expect(rows.map((row) => row.order_id)).not.toContain(t.b.only.orderId);
    // A's own orders are all there in the shared database, and none exist in the dedicated one.
    expect(rows.length).toBe(database === "shared" ? 176 : 0);
  });

  it.each(DATABASES)("shows A none of B's rows in any table of the %s database", async (database) => {
    const probes = await asA(database, (db) => probeTables(db, t.a.orgId));
    for (const probe of probes) expect(probe.others, `${database}: ${probe.table}`).toBe(0);
  });

  it.each(DATABASES)("shows nothing at all in the %s database when no company is set", async (database) => {
    const probes = await inRolledBackTransaction((db) => probeTables(db, t.a.orgId), "connector", database);
    for (const probe of probes) expect(probe.own + probe.others, `${database}: ${probe.table}`).toBe(0);
  });

  it("finds B's customer by name in neither database", async () => {
    for (const database of DATABASES) {
      const rows = await asA(database, async (db) => (await db.query("SELECT * FROM customers WHERE name = $1", [t.b.only.customer])).rows);
      expect(rows, database).toEqual([]);
    }
  });
});

describe("guessed order IDs", () => {
  it("can't fetch B's order by its ID, with or without B's company in the WHERE clause", async () => {
    for (const database of DATABASES) {
      const byId = await asA(database, async (db) => (await db.query("SELECT * FROM orders WHERE order_id = $1", [t.b.only.orderId])).rows);
      const byCompanyAndId = await asA(
        database,
        async (db) => (await db.query("SELECT * FROM orders WHERE org_id = $1 AND order_id = $2", [t.b.orgId, t.b.only.orderId])).rows,
      );
      const lines = await asA(database, async (db) => (await db.query("SELECT * FROM order_items WHERE order_id = $1", [t.b.only.orderId])).rows);
      expect([byId, byCompanyAndId, lines], database).toEqual([[], [], []]);
    }
  });

  it("can't fetch B's order even if A's queries were sent to B's database by mistake", async () => {
    // A routing bug, made on purpose: A's tenant context with B's database.
    const rows = await forTenant({ orgId: t.a.orgId, database: "HYPERDRIVE_ENTERPRISE" }, async (db) =>
      (await db.query("SELECT order_id FROM orders WHERE order_id = $1 OR org_id = $2", [t.b.only.orderId, t.b.orgId])).rows,
    );
    expect(rows).toEqual([]);
  });
});

describe("writing as A into B", () => {
  it("is refused by row-level security in B's database (WITH CHECK)", async () => {
    const code = await asA("enterprise", (db) => writeForOtherCompany(db, t.b.orgId, t.b.only.customerId));
    expect(code).toBe("42501");
  });

  it("is refused for B's settings", async () => {
    const code = await asA("enterprise", async (db) => {
      try {
        await db.query("UPDATE public.tenant_settings SET currency = 'USD' WHERE org_id = $1", [t.b.orgId]);
        // An UPDATE the policy hides matches no row: check nothing changed.
        const { rows } = await db.query("SELECT 1 FROM public.tenant_settings WHERE org_id = $1", [t.b.orgId]);
        return rows.length === 0 ? "invisible" : "visible";
      } catch (error) {
        return (error as { code?: string }).code ?? "error";
      }
    });
    expect(["invisible", "42501"]).toContain(code);
  });
});

describe("the tenants catalog", () => {
  it("doesn't show A where B's data lives", async () => {
    const rows = await asA("shared", async (db) => (await db.query("SELECT org_id FROM public.tenants")).rows);
    expect(rows).toEqual([]);
  });
});

describe("KV keys", () => {
  it("are built from the tenant context, so A's can never be B's", () => {
    expect(tenantKey(t.a.ctx, "settings")).toBe(`org:${t.a.orgId}:settings`);
    expect(tenantKey(t.a.ctx, "settings")).not.toBe(tenantKey(t.b.ctx, "settings"));
    expect(tenantObjectName(t.a.ctx)).not.toBe(tenantObjectName(t.b.ctx));
    expect(companyObjectName(t.a.ctx)).not.toBe(companyObjectName(t.b.ctx));
  });

  it("refuse a part that tries to walk into B's keys", () => {
    for (const part of [`:org:${t.b.orgId}`, `x:org:${t.b.orgId}:settings`, `../${t.b.orgId}`.replace("/", ":")]) {
      expect(() => tenantKey(t.a.ctx, part)).toThrow();
    }
  });

  it("keep a company whose ID starts with another's apart", async () => {
    // "org:abc:" never matches keys of "abc1": the colon ends the company part.
    await env.CONFIG.put(tenantKey({ orgId: `${t.a.orgId}1` }, "settings"), "{}");
    const { keys } = await env.CONFIG.list({ prefix: `${tenantKey(t.a.ctx, "settings").slice(0, -"settings".length)}` });
    expect(keys.map((key) => key.name)).not.toContain(`org:${t.a.orgId}1:settings`);
  });

  it("never serve A the settings B has cached", async () => {
    expect(await env.CONFIG.get(tenantKey(t.b.ctx, "settings"), "json")).toMatchObject({ currency: "AED" });
    expect(await getCompanySettings(t.a.ctx)).toMatchObject({ currency: "PKR" });
    // And A's own cache entry is A's.
    expect(await env.CONFIG.get(tenantKey(t.a.ctx, "settings"), "json")).toMatchObject({ currency: "PKR" });
  });
});
