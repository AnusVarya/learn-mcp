import type { Client as McpClient } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Identity } from "../src/auth/identity";
import { COMPARISON_NAMES } from "../src/sales/comparisons";
import { QUESTION_NAMES } from "../src/sales/questions";
import { GROUP_BYS } from "../src/sales/summary";
import { connect } from "./helpers";
import { B_ONLY, type Companies, probeTables, twoCompanies, writeForOtherCompany } from "./matrix";
import { inRolledBackTransaction, setTenant } from "./pg";

// The data matrix (book lesson 19.12): act as company A against every
// business table and every tool, and find nothing of company B's, while
// still seeing all of A's own. Both companies hold the same sample data, and
// B also has a customer and an order of its own (B Only Traders, SO-20001),
// so a leak shows up as a number that's too big or a name that shouldn't be
// there.
//
// What this matrix can and can't catch is spelled out in NOTES.md and proved
// by test/planted-bugs.test.ts.

type ToolResult = { isError?: boolean; content?: unknown; structuredContent?: unknown };
const text = (result: ToolResult) =>
  (result.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("\n");
const everything = (result: ToolResult) => `${text(result)}\n${JSON.stringify(result.structuredContent ?? null)}`;

let companies: Companies;
let asA: McpClient;
let asB: McpClient;
beforeAll(async () => {
  companies = await twoCompanies("matrix");
  const identity = (orgId: string): Identity => ({ userId: `user-${orgId}`, orgId, role: "admin", clientId: "test-client" });
  asA = await connect(identity(companies.a));
  asB = await connect(identity(companies.b));
});
afterAll(async () => {
  await asA.close();
  await asB.close();
});

const call = async (client: McpClient, name: string, args: Record<string, unknown> = {}) =>
  (await client.callTool({ name, arguments: args })) as ToolResult;

describe("the data matrix: every table, as company A through the connector role", () => {
  it("shows A all of its own rows and none of anyone else's", async () => {
    const probes = await inRolledBackTransaction(async (db) => {
      await setTenant(db, companies.a);
      return probeTables(db, companies.a);
    }, "connector");
    for (const probe of probes) {
      expect(probe.others, `${probe.table} shows another company's rows`).toBe(0);
    }
    // The tables the tools read are readable, and A's rows are all there.
    for (const table of ["public.categories", "public.products", "public.customers", "public.orders", "public.order_items", "staging.flat_sales"]) {
      expect(probes.find((p) => p.table === table)).toMatchObject({ readable: true });
      expect(probes.find((p) => p.table === table)?.own, `${table} hides A's own rows`).toBeGreaterThan(0);
    }
  });

  it("shows nothing at all when no company is set (fails closed)", async () => {
    const probes = await inRolledBackTransaction((db) => probeTables(db, companies.a), "connector");
    for (const probe of probes) expect(probe.own + probe.others, probe.table).toBe(0);
  });

  it("finds nothing of B's even when A asks for it by key", async () => {
    const rows = await inRolledBackTransaction(async (db) => {
      await setTenant(db, companies.a);
      return (await db.query("SELECT * FROM orders WHERE org_id = $1 AND order_id = $2", [companies.b, B_ONLY.orderId])).rows;
    }, "connector");
    expect(rows).toEqual([]);
  });

  it("refuses a write for B made while acting for A (WITH CHECK)", async () => {
    const refused = await inRolledBackTransaction(async (db) => {
      await setTenant(db, companies.a);
      return writeForOtherCompany(db, companies.b, companies.bOnlyCustomerId);
    }, "connector");
    expect(refused).toBe("42501"); // new row violates row-level security policy
  });
});

describe("the data matrix: every tool, as company A", () => {
  it("describe_schema counts only A's rows", async () => {
    const { tables } = (await call(asA, "describe_schema")).structuredContent as {
      tables: Array<{ name: string; rowsInYourCompany: number }>;
    };
    expect(tables.find((t) => t.name === "public.orders")?.rowsInYourCompany).toBe(175); // B has 176
    expect(tables.find((t) => t.name === "public.customers")?.rowsInYourCompany).toBe(11); // B has 12
  });

  it.each(QUESTION_NAMES)("answer_business_question %s answers from A's data only", async (question) => {
    const result = await call(asA, "answer_business_question", { question, limit: 50 });
    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { rows: unknown[] }).rows.length).toBeGreaterThan(0);
    expect(everything(result)).not.toContain(B_ONLY.name);
  });

  it("answer_business_question does show B its own customer (so the check above means something)", async () => {
    const result = await call(asB, "answer_business_question", { question: "top_customers", limit: 50 });
    expect(everything(result)).toContain(B_ONLY.name);
  });

  it.each(COMPARISON_NAMES)("compare_designs %s compares A's data only", async (question) => {
    const result = await call(asA, "compare_designs", { question });
    expect(result.isError).toBeFalsy();
    expect(everything(result)).not.toContain(B_ONLY.name);
  });

  it("list_orders pages through A's 175 orders and finds none of B's", async () => {
    const all = (await call(asA, "list_orders", { limit: 50 })).structuredContent as { totalMatching: number };
    expect(all.totalMatching).toBe(175);
    const bOnly = (await call(asA, "list_orders", { customer: B_ONLY.name })).structuredContent as { totalMatching: number };
    expect(bOnly.totalMatching).toBe(0);
  });

  it.each(GROUP_BYS)("get_sales_summary by %s totals A's sales only", async (group_by) => {
    const result = await call(asA, "get_sales_summary", { group_by, limit: 50 });
    const { total } = result.structuredContent as { total: { orders: number; revenue: number } };
    expect(total).toMatchObject({ orders: 175, revenue: 3960040 });
    expect(everything(result)).not.toContain(B_ONLY.name);
  });

  it("create_order says the same 'not found' for B's customer as for one that doesn't exist", async () => {
    const line = [{ product: "Saffron 1g", quantity: 1 }];
    const othersCustomer = text(await call(asA, "create_order", { customer: B_ONLY.name, lines: line }));
    const nobody = text(await call(asA, "create_order", { customer: "Nobody At All", lines: line }));
    // Identical once the name typed is taken out: nothing tells A that B's customer exists.
    expect(othersCustomer.replace(B_ONLY.name, "<name>")).toBe(nobody.replace("Nobody At All", "<name>"));
    // Same by email.
    const byEmail = text(await call(asA, "create_order", { customer: B_ONLY.email, lines: line }));
    expect(byEmail.replace(B_ONLY.email, "<name>")).toBe(nobody.replace("Nobody At All", "<name>"));
  });

  it("list_orders can't be steered to B's orders with B's own cursor", async () => {
    const bPage = (await call(asB, "list_orders", { limit: 1 })).structuredContent as { nextCursor: string };
    const page = (await call(asA, "list_orders", { limit: 50, cursor: bPage.nextCursor })).structuredContent as {
      orders: Array<{ order_id: string; customer: string }>;
    };
    expect(page.orders.some((o) => o.customer === B_ONLY.name || o.order_id === B_ONLY.orderId)).toBe(false);
  });
});
