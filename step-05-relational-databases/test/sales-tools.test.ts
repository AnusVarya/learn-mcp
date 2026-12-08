import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Client } from "@modelcontextprotocol/client";
import type { Identity } from "../src/auth/identity";
import { connect } from "./helpers";

// The three read-only sales tools, called through a real MCP client against
// the test run's database (migrations 0001 to 0005 applied). The demo
// company has the sample data; another company has none, and must never
// see the demo company's.

const demo: Identity = { userId: "user-demo", orgId: "demo-company", role: "member", clientId: "test-client" };
const otherCompany: Identity = { userId: "user-other", orgId: "other-company", role: "admin", clientId: "test-client" };

type ToolResult = { isError?: boolean; content?: unknown; structuredContent?: unknown };
type Rows = Array<Record<string, string | number | null>>;
const text = (result: ToolResult) =>
  (result.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("\n");

let asDemo: Client;
let asOther: Client;
beforeAll(async () => {
  asDemo = await connect(demo);
  asOther = await connect(otherCompany);
});
afterAll(async () => {
  await asDemo.close();
  await asOther.close();
});

const call = async (client: Client, name: string, args: Record<string, unknown> = {}) =>
  (await client.callTool({ name, arguments: args })) as ToolResult;
const ask = async (client: Client, args: Record<string, unknown>) =>
  (await call(client, "answer_business_question", args)).structuredContent as { rows: Rows };

describe("the sales tools as the model sees them", () => {
  it("are read-only, and take named questions, never SQL", async () => {
    const { tools } = await asDemo.listTools();
    for (const name of ["describe_schema", "answer_business_question", "compare_designs"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?.annotations?.readOnlyHint).toBe(true);
      expect(tool?.annotations?.destructiveHint).toBe(false);
      expect(JSON.stringify(tool?.inputSchema)).not.toMatch(/sql|query/i);
    }
    const answer = tools.find((t) => t.name === "answer_business_question");
    const questions = (answer?.inputSchema.properties as Record<string, { enum?: string[] }>).question?.enum;
    expect(questions).toHaveLength(10);
    expect(questions).toContain("monthly_revenue");
    expect(questions).toContain("top_products");
  });

  it("refuses a question that isn't one of the ten", async () => {
    const outcome = await asDemo
      .callTool({ name: "answer_business_question", arguments: { question: "DROP TABLE orders" } })
      .then((result) => ({ isError: (result as ToolResult).isError === true }))
      .catch((error: { code?: number }) => ({ isError: true, code: error.code }));
    expect(outcome.isError).toBe(true);
  });
});

describe("describe_schema", () => {
  it("describes the tables, with the company in every key", async () => {
    const { tables } = (await call(asDemo, "describe_schema")).structuredContent as {
      tables: Array<{
        name: string;
        rowsInYourCompany: number;
        primaryKey: string[];
        foreignKeys: Array<{ columns: string[]; references: { table: string; columns: string[] } }>;
      }>;
    };
    expect(tables.map((t) => t.name)).toEqual([
      "public.categories", "public.products", "public.customers", "public.orders", "public.order_items", "staging.flat_sales",
    ]);
    const orders = tables.find((t) => t.name === "public.orders");
    expect(orders?.primaryKey).toEqual(["org_id", "order_id"]);
    expect(orders?.rowsInYourCompany).toBe(175);
    expect(orders?.foreignKeys).toEqual([
      expect.objectContaining({ columns: ["org_id", "customer_id"], references: { table: "public.customers", columns: ["org_id", "customer_id"] } }),
    ]);
    for (const table of tables) {
      expect(table.primaryKey[0]).toBe("org_id");
      for (const fk of table.foreignKeys) {
        expect(fk.columns[0]).toBe("org_id");
        expect(fk.references.columns[0]).toBe("org_id");
      }
    }
  });

  it("counts only the caller's company's rows", async () => {
    const { tables } = (await call(asOther, "describe_schema")).structuredContent as {
      tables: Array<{ rowsInYourCompany: number }>;
    };
    expect(tables.every((t) => t.rowsInYourCompany === 0)).toBe(true);
  });
});

describe("answer_business_question", () => {
  it("monthly_revenue: twelve months that add up to the year's revenue", async () => {
    const { rows } = await ask(asDemo, { question: "monthly_revenue" });
    expect(rows.map((r) => r.month)).toEqual([
      "2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05",
      "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11",
    ]);
    const total = rows.reduce((sum, r) => sum + Number(r.revenue), 0);
    expect(total).toBeCloseTo(3960040, 2);
  });

  it("narrows to a date range and a row limit", async () => {
    const march = await ask(asDemo, { question: "monthly_revenue", from: "2026-03-01", to: "2026-03-31" });
    expect(march.rows).toEqual([{ month: "2026-03", orders: expect.any(Number), revenue: 473180 }]);
    const top3 = await ask(asDemo, { question: "top_products", limit: 3 });
    expect(top3.rows).toHaveLength(3);
    const revenues = top3.rows.map((r) => Number(r.revenue));
    expect([...revenues].sort((a, b) => b - a)).toEqual(revenues);
  });

  it("price_changes: finds Sunflower Oil's two prices", async () => {
    const { rows } = await ask(asDemo, { question: "price_changes" });
    expect(rows).toEqual([
      { product: "Sunflower Oil 5L", list_price: 3150, prices_paid: 2, lowest_paid: 2950, highest_paid: 3150 },
    ]);
  });

  it("answers every one of the ten questions", async () => {
    const { tools } = await asDemo.listTools();
    const answer = tools.find((t) => t.name === "answer_business_question");
    const questions = (answer?.inputSchema.properties as Record<string, { enum: string[] }>).question?.enum ?? [];
    for (const question of questions) {
      const result = await call(asDemo, "answer_business_question", { question });
      expect(result.isError, question).toBeFalsy();
      expect(((result.structuredContent as { rows: Rows }).rows).length, question).toBeGreaterThan(0);
    }
  });

  it("explains a backwards date range instead of answering", async () => {
    const result = await call(asDemo, "answer_business_question", { question: "monthly_revenue", from: "2026-06-01", to: "2026-01-01" });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("after 'to'");
  });

  it("never shows one company another company's sales", async () => {
    for (const question of ["monthly_revenue", "top_customers", "top_products", "price_changes"]) {
      expect((await ask(asOther, { question })).rows, question).toEqual([]);
    }
  });
});

describe("compare_designs", () => {
  it("total_revenue: the sheet loses the four orders typed on one row", async () => {
    const result = (await call(asDemo, "compare_designs", { question: "total_revenue" })).structuredContent as {
      flat: Rows; normalized: Rows; differences: string[]; anomalies: string[];
    };
    expect(result.flat).toEqual([{ total: "all orders", orders: 171, revenue: 3848910 }]);
    expect(result.normalized).toEqual([{ total: "all orders", orders: 175, revenue: 3960040 }]);
    expect(result.differences).toHaveLength(2);
    expect(result.anomalies.join("\n")).toContain("4 row(s) put several products in one cell");
    expect(result.anomalies.join("\n")).toContain("Gulshan Mart has more than one city");
    expect(result.anomalies.join("\n")).toContain("Sunflower Oil 5L appears at several prices");
  });

  it("revenue_by_city: Gulshan Mart's split city moves revenue between Karachi and Hyderabad", async () => {
    const { differences } = (await call(asDemo, "compare_designs", { question: "revenue_by_city" })).structuredContent as {
      differences: string[];
    };
    expect(differences).toContain("Karachi: revenue is 801680 in the flat sheet, 557750 normalized.");
    expect(differences).toContain("Hyderabad: revenue is 428810 in the flat sheet, 699590 normalized.");
  });

  it("customer_cities: two cities in the sheet, one normalized", async () => {
    const { differences } = (await call(asDemo, "compare_designs", { question: "customer_cities" })).structuredContent as {
      differences: string[];
    };
    expect(differences).toEqual(["Gulshan Mart: cities is Hyderabad, Karachi in the flat sheet, Hyderabad normalized."]);
  });

  it("tells a company without the sample spreadsheet how to get it", async () => {
    const result = await call(asOther, "compare_designs", { question: "total_revenue" });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("npm run db:seed");
  });
});
