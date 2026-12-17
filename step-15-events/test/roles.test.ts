import { describe, expect, it } from "vitest";
import { inRolledBackTransaction, sqlErrorCode } from "./pg";

// The connector role (db/migrations/0006_connector_role.sql) is the only role
// the Worker uses. These tests read its attributes as the owner, then try
// everything it must not do, connected as the role itself. Each failure is
// 42501 (insufficient_privilege): Postgres refused, not a bug in our SQL.

type RoleRow = {
  rolsuper: boolean;
  rolbypassrls: boolean;
  rolcreaterole: boolean;
  rolcreatedb: boolean;
  rolreplication: boolean;
  memberships: number;
};

describe("the connector role, stockroom_app", () => {
  it("can't skip row-level security or gain any other power", async () => {
    const role = await inRolledBackTransaction(async (db) => {
      const { rows } = await db.query<RoleRow>(
        `SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication,
                (SELECT count(*)::int FROM pg_auth_members WHERE member = r.oid) AS memberships
         FROM pg_roles AS r WHERE rolname = 'stockroom_app'`,
      );
      return rows[0];
    });
    // The one that matters most: a role with BYPASSRLS skips every policy.
    expect(role?.rolbypassrls).toBe(false);
    expect(role).toEqual({
      rolsuper: false,
      rolbypassrls: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolreplication: false,
      // No role memberships: joining neon_superuser would bring BYPASSRLS.
      memberships: 0,
    });
  });

  it("can't change the schema", async () => {
    await inRolledBackTransaction(async (db) => {
      expect(await sqlErrorCode(db, "CREATE TABLE public.sneaky (id int)")).toBe("42501");
      expect(await sqlErrorCode(db, "CREATE SCHEMA sneaky")).toBe("42501");
      expect(await sqlErrorCode(db, "ALTER TABLE orders ADD COLUMN note text")).toBe("42501");
      expect(await sqlErrorCode(db, "DROP TABLE order_items")).toBe("42501");
      expect(await sqlErrorCode(db, "CREATE INDEX sneaky_idx ON orders (order_date)")).toBe("42501");
    }, "connector");
  });

  it("can't update, delete or truncate business rows", async () => {
    await inRolledBackTransaction(async (db) => {
      expect(await sqlErrorCode(db, "UPDATE products SET list_price = 0")).toBe("42501");
      expect(await sqlErrorCode(db, "DELETE FROM orders")).toBe("42501");
      // TRUNCATE skips row-level security, so the role must never have it.
      expect(await sqlErrorCode(db, "TRUNCATE order_items")).toBe("42501");
      expect(await sqlErrorCode(db, "INSERT INTO customers (org_id, name, email, city) VALUES ('x', 'x', 'x@x.pk', 'x')")).toBe(
        "42501",
      );
    }, "connector");
  });

  it("can't read the staging tables no tool needs, or the migrations table", async () => {
    await inRolledBackTransaction(async (db) => {
      expect(await sqlErrorCode(db, "SELECT * FROM staging.orders_2nf")).toBe("42501");
      expect(await sqlErrorCode(db, "SELECT * FROM public.schema_migrations")).toBe("42501");
    }, "connector");
  });

  it("can read the tables the tools read", async () => {
    await inRolledBackTransaction(async (db) => {
      for (const table of ["categories", "products", "customers", "orders", "order_items", "staging.flat_sales"]) {
        expect(await sqlErrorCode(db, `SELECT count(*) FROM ${table}`)).toBeNull();
      }
    }, "connector");
  });
});
