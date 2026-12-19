import type { Client as McpClient } from "@modelcontextprotocol/client";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyDemoCompany } from "../scripts/seed-demo";
import { resolveTenant } from "../src/tenant/context";
import { DATABASE_BINDINGS, isDatabaseBinding } from "../src/tenant/databases";
import { lookupPlacement } from "../src/tenant/router";
import { connect, tenant } from "./helpers";
import { asOwnerFor, inRolledBackTransaction, setTenant, sqlErrorCode } from "./pg";

// The tenant router (src/tenant/router.ts) and the two tiers (TENANCY.md).
//
// Two companies, both with the sample data:
//   - S, on the shared tier: its rows are in the shared database (HYPERDRIVE).
//   - E, on the dedicated tier: its rows are only in the run's dedicated
//     database (stockroom_enterprise, HYPERDRIVE_ENTERPRISE), plus one
//     customer and order of its own, so E's data is easy to spot anywhere.
// E has a row in the tenants catalog; S has none, which means shared.

const E_ONLY = { name: "Enterprise Only Retail", email: "e-only@example.pk", city: "Quetta", orderId: "SO-30001" };

type ToolResult = { isError?: boolean; content?: unknown; structuredContent?: unknown };
type OrdersPage = { orders: Array<{ order_id: string; customer: string }>; totalMatching: number | null };
const everything = (result: ToolResult) => JSON.stringify([result.content, result.structuredContent ?? null]);

let S: string;
let E: string;
let asS: McpClient;
let asE: McpClient;

beforeAll(async () => {
  const id = crypto.randomUUID().slice(0, 8);
  S = `router-s-${id}`;
  E = `router-e-${id}`;
  await Promise.all([
    asOwnerFor(S, (db) => copyDemoCompany(db, S)),
    asOwnerFor(E, (db) => copyDemoCompany(db, E), "enterprise"),
    // E's placement, written in the shared database's catalog, as an operator would.
    asOwnerFor(E, (db) =>
      db.query("INSERT INTO public.tenants (org_id, tier, database_binding, reason) VALUES ($1, 'dedicated', 'HYPERDRIVE_ENTERPRISE', 'Test contract: own database')", [E]),
    ),
  ]);
  // E's own customer and order, in its own transaction once the copy is in.
  await asOwnerFor(
    E,
    async (db) => {
      const { rows } = await db.query<{ customer_id: string }>(
        "INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, $4) RETURNING customer_id::text",
        [E, E_ONLY.name, E_ONLY.email, E_ONLY.city],
      );
      await db.query("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, '2026-11-20')", [
        E,
        E_ONLY.orderId,
        rows[0]!.customer_id,
      ]);
      // An order needs at least one line to be listed, as in test/matrix.ts.
      await db.query(
        `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
         SELECT $1, $2, product_id, 2, list_price FROM products WHERE org_id = $1 AND name = 'Saffron 1g'`,
        [E, E_ONLY.orderId],
      );
    },
    "enterprise",
  );
  asS = await connect(tenant(`user-${S}`, S, "admin"));
  asE = await connect(tenant(`user-${E}`, E, "admin", "dedicated"));
});
afterAll(async () => {
  // `?.`: if setup failed before connecting, there's nothing to close, and
  // the setup's own error is the one worth reading.
  await asS?.close();
  await asE?.close();
});

const listOrders = async (client: McpClient, args: Record<string, unknown> = {}) =>
  (await client.callTool({ name: "list_orders", arguments: args })) as ToolResult;

describe("the tenant router", () => {
  it("puts a company with no tenants row on the shared tier", async () => {
    expect(await lookupPlacement(S)).toEqual({ tier: "shared", database: "HYPERDRIVE" });
  });

  it("sends a dedicated company to its own database", async () => {
    expect(await lookupPlacement(E)).toEqual({ tier: "dedicated", database: "HYPERDRIVE_ENTERPRISE" });
  });

  it("puts the placement in the tenant context when a member of E connects", async () => {
    const now = new Date().toISOString();
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(
        `insert or replace into "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") values ('router-user', 'Router', 'router@example.com', 0, ?, ?)`,
      ).bind(now, now),
      env.AUTH_DB.prepare(`insert or replace into "organization" ("id", "name", "slug", "createdAt") values (?, 'Enterprise', ?, ?)`).bind(E, E, now),
      env.AUTH_DB.prepare(
        `insert or replace into "member" ("id", "organizationId", "userId", "role", "createdAt") values ('router-m', ?, 'router-user', 'member', ?)`,
      ).bind(E, now),
    ]);
    const result = await resolveTenant(env.AUTH_DB, { sub: "router-user", org_id: E, azp: "test-client" }, "https://example.com/meta");
    expect(result.ok && { tier: result.tenant.tier, database: result.tenant.database }).toEqual({
      tier: "dedicated",
      database: "HYPERDRIVE_ENTERPRISE",
    });
  });

  it("only knows the bindings on its allowlist", () => {
    expect(DATABASE_BINDINGS).toEqual(["HYPERDRIVE", "HYPERDRIVE_ENTERPRISE"]);
    for (const bad of ["AUTH_DB", "hyperdrive", "", "HYPERDRIVE_OTHER", undefined]) expect(isDatabaseBinding(bad)).toBe(false);
  });
});

describe("the tenants catalog", () => {
  it("refuses a placement that doesn't add up", async () => {
    await inRolledBackTransaction(async (db) => {
      await setTenant(db, "catalog-check");
      const insert = (tier: string, binding: string, reason: string | null) =>
        sqlErrorCode(db, "INSERT INTO public.tenants (org_id, tier, database_binding, reason) VALUES ('catalog-check', $1, $2, $3)", [
          tier,
          binding,
          reason,
        ]);
      // 23514: check_violation.
      expect(await insert("dedicated", "HYPERDRIVE", "contract")).toBe("23514"); // dedicated in the shared database
      expect(await insert("shared", "HYPERDRIVE_ENTERPRISE", null)).toBe("23514"); // shared in a dedicated one
      expect(await insert("dedicated", "HYPERDRIVE_ENTERPRISE", null)).toBe("23514"); // dedicated without a reason
      expect(await insert("dedicated", "HYPERDRIVE_ENTERPRISE", "  ")).toBe("23514");
      expect(await insert("dedicated", "hyperdrive_enterprise", "contract")).toBe("23514"); // not a binding name
      expect(await insert("premium", "HYPERDRIVE", null)).toBe("23514");
      expect(await insert("dedicated", "HYPERDRIVE_ENTERPRISE", "contract")).toBeNull();
    });
  });

  it("can't be changed by the Worker's role, which only reads it", async () => {
    await inRolledBackTransaction(async (db) => {
      await setTenant(db, S);
      expect(await sqlErrorCode(db, "INSERT INTO public.tenants (org_id, tier, database_binding) VALUES ($1, 'shared', 'HYPERDRIVE')", [S])).toBe("42501");
      expect(await sqlErrorCode(db, "UPDATE public.tenants SET tier = 'shared'")).toBe("42501");
    }, "connector");
  });

  it("shows a company its own row only", async () => {
    const rows = await inRolledBackTransaction(async (db) => {
      await setTenant(db, S);
      return (await db.query("SELECT org_id FROM public.tenants")).rows;
    }, "connector");
    expect(rows).toEqual([]); // E's row exists, but S can't see it
  });
});

describe("the same tool code on both tiers", () => {
  it("answers a shared company from the shared database", async () => {
    const page = (await listOrders(asS)).structuredContent as OrdersPage;
    expect(page.totalMatching).toBe(175);
  });

  it("answers a dedicated company from its own database, which holds its own order", async () => {
    const page = (await listOrders(asE, { customer: E_ONLY.name })).structuredContent as OrdersPage;
    expect(page.orders.map((o) => o.order_id)).toEqual([E_ONLY.orderId]);
    expect(((await listOrders(asE)).structuredContent as OrdersPage).totalMatching).toBe(176);
  });

  it("keeps E's rows out of the shared database entirely", async () => {
    const count = await asOwnerFor(E, async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [E])).rows[0]?.n);
    expect(count).toBe(0);
  });

  it("never shows the shared company anything of E's, through any tool", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [
      ["list_orders", { customer: E_ONLY.name }],
      ["get_sales_summary", { group_by: "customer" }],
      ["answer_business_question", { question: "top_customers" }],
    ];
    for (const [name, args] of calls) {
      const seen = everything((await asS.callTool({ name, arguments: args })) as ToolResult);
      expect(seen, name).not.toContain(E_ONLY.name);
      expect(seen, name).not.toContain(E_ONLY.orderId);
    }
  });

  it("finds nothing, never another company's data, if E were ever sent to the shared database", async () => {
    // A routing mistake, made on purpose: E's context with the shared database.
    const misrouted = await connect({ ...tenant(`user-${E}`, E, "admin"), tier: "dedicated" });
    const page = (await listOrders(misrouted)).structuredContent as OrdersPage;
    expect(page.totalMatching).toBe(0);
    await misrouted.close();
  });
});
