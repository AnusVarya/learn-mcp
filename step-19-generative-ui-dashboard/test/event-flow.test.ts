import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { copyDemoCompany } from "../scripts/seed-demo";
import { describeEvents, type EventName, EVENTS, type SalesEvent } from "../src/events/definitions";
import { SKILL_FILES } from "../src/skills/generated/files";
import type { TenantContext } from "../src/tenant/context";
import { connect, rpc } from "./helpers";
import { asOwnerFor } from "./pg";
import { addMember, type Company } from "./report-helpers";

// From an event to a widget or a task (step 15). A test can't check what a
// model decides. It can check that the instructions we give it work: that
// each call they describe is valid, and shows or starts what they promise.

type Tool = { name: string; inputSchema: { properties?: Record<string, unknown>; required?: string[] }; _meta?: { ui?: { resourceUri?: string } } };
const SKILL = SKILL_FILES["respond-to-sales-events"];
const EXAMPLE = SKILL["references/example-flow.md"];

const run = crypto.randomUUID().slice(0, 8);
const company: Company = { orgId: `flow-${run}`, tier: "shared", database: "shared" };

afterEach(() => vi.restoreAllMocks());

describe("what the model is told to do with an event", () => {
  const toolsOf = async () => {
    const { result } = await rpc({ ...(await addMember({ ...company, orgId: `flow-tools-${run}` })) }, "tools/list");
    return new Map((result!.tools as Tool[]).map((tool) => [tool.name, tool]));
  };

  it("each event names a tool that shows a widget, and says it's not a request or needs asking first", async () => {
    const tools = await toolsOf();
    const widgets: Record<EventName, string[]> = {
      "order.created": ["ui://stockroom/orders-table.html"],
      "sales.threshold_reached": ["ui://stockroom/sales-chart.html", "ui://stockroom/task-status.html"],
    };
    for (const { name, description } of describeEvents()) {
      const named = [...tools.values()].filter((tool) => description.includes(tool.name));
      expect(named.map((tool) => tool._meta?.ui?.resourceUri).sort(), name).toEqual(widgets[name]);
    }
    expect(EVENTS["order.created"].description).toContain("not a request");
    expect(EVENTS["sales.threshold_reached"].description).toContain("Only if the user asked beforehand");
  });

  it("the skill's example calls fit the tools, and its example events fit the events", async () => {
    const tools = await toolsOf();
    const calls = [...EXAMPLE.matchAll(/Call `(\w+)`:\n\n```json\n(.+?)\n```/gs)];
    expect(calls.map(([, tool]) => tool)).toEqual(["list_orders", "get_sales_summary", "generate_sales_report"]);
    for (const [, name, json] of calls) {
      const { properties = {}, required = [] } = tools.get(name!)!.inputSchema;
      const args = Object.keys(JSON.parse(json!) as object);
      expect(args.filter((arg) => !(arg in properties)), name).toEqual([]);
      // A field with a default is listed as required by some schema versions, so check only those without one.
      expect(required.filter((r) => !args.includes(r) && !("default" in (properties[r] as object))), name).toEqual([]);
    }
    const events = [...EXAMPLE.matchAll(/```json\n(.+?)\n```/gs)].map(([, json]) => JSON.parse(json!) as object);
    const orders = events.filter((e) => "order_id" in e);
    const targets = events.filter((e) => "threshold" in e);
    expect([orders.length, targets.length]).toEqual([2, 1]);
    for (const data of orders) expect(EVENTS["order.created"].data.strict().safeParse(data).success).toBe(true);
    for (const data of targets) expect(EVENTS["sales.threshold_reached"].data.strict().safeParse(data).success).toBe(true);
  });
});

// The skill's example, followed step by step, with real orders.
describe("the example flow", () => {
  beforeAll(() => asOwnerFor(company.orgId, (db) => copyDemoCompany(db, company.orgId)));

  const call = async (who: TenantContext, name: string, args: Record<string, unknown>) => {
    const { result, error } = await rpc(who, "tools/call", { name, arguments: args });
    expect(error).toBeUndefined();
    expect(result!.isError, JSON.stringify(result!.content)).toBeFalsy();
    return result!;
  };
  const eventsSince = async (who: TenantContext, name: EventName, cursor: string | null, filters = {}) => {
    const { result } = await rpc(who, "events/poll", { name, arguments: filters, cursor });
    return result as { events: SalesEvent[]; cursor: string };
  };
  /** The first and last day of a month written as YYYY-MM. */
  const daysOf = (month: string) => {
    const [year, number] = month.split("-").map(Number) as [number, number];
    return { from: `${month}-01`, to: new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10) };
  };

  it("goes from an order to the orders table, then to the sales chart and one report task", async () => {
    // The report's run stops at its first step: report-workflow.test.ts covers what runs do.
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    await runs.modifyAll(async (m) => {
      await m.mockStepResult({ name: "start" }, { go: false, outcome: "stopped by the test" });
    });
    const create = vi.spyOn(env.SALES_REPORTS, "create");
    const who = await addMember(company, "admin");

    // Setting up: a target just above this month's sales, and where to listen from.
    const days = daysOf(new Date().toISOString().slice(0, 7));
    const before = (await call(who, "get_sales_summary", { group_by: "month", ...days })).structuredContent as { total: { revenue: number } };
    // Step 16: replacing the playbook needs the person's confirmation, which this client gives.
    const admin = await connect(who);
    const saved = await admin.callTool({ name: "update_company_playbook", arguments: { monthly_revenue_target: before.total.revenue + 1 } });
    await admin.close();
    expect(saved.isError, JSON.stringify(saved.content)).toBeFalsy();
    const { cursor } = await eventsSince(who, "order.created", null);

    // A large order, which also reaches the target.
    const placed = (await call(who, "create_order", { customer: "Gulshan Mart", lines: [{ product: "Saffron 1g", quantity: 100 }] })).structuredContent;
    const [order] = (await eventsSince(who, "order.created", cursor, { min_total: 1 })).events;
    const [target] = (await eventsSince(who, "sales.threshold_reached", cursor)).events;
    if (order?.name !== "order.created" || target?.name !== "sales.threshold_reached") throw new Error("both events should have arrived");

    // order.created -> list_orders, with nothing but the event's own fields.
    const { order_date, customer_name, order_id } = order.data;
    const table = (await call(who, "list_orders", { from: order_date, to: order_date, customer: customer_name })).structuredContent;
    const shown = (table as { orders: Array<{ order_id: string; total: number }> }).orders.find((o) => o.order_id === order_id);
    expect(shown).toMatchObject({ order_id: (placed as { order_id: string }).order_id, total: order.data.total });

    // sales.threshold_reached -> get_sales_summary: the month adds up to what the event said.
    const chart = (await call(who, "get_sales_summary", { group_by: "product", ...daysOf(target.data.month), limit: 5 })).structuredContent;
    expect((chart as { total: { revenue: number } }).total.revenue).toBeCloseTo(target.data.total, 2);

    // -> generate_sales_report: a task, for the year that includes this month.
    const year = Number(target.data.month.slice(0, 4));
    const task = await call(who, "generate_sales_report", { year });
    expect(task).toMatchObject({ resultType: "task", taskId: expect.any(String) });
    expect(create).toHaveBeenCalledTimes(1);
    const status = (await call(who, "get_report_status", { run_id: task.taskId })).structuredContent;
    expect(status).toMatchObject({ period_from: `${year}-01-01`, period_to: `${year}-12-31` });
  });

  it("starts one report when the event arrives twice", async () => {
    const create = vi.spyOn(env.SALES_REPORTS, "create").mockResolvedValue({ id: "unused" } as unknown as WorkflowInstance);
    vi.spyOn(env.SALES_REPORTS, "get").mockResolvedValue({ status: async () => ({ status: "running" }) } as unknown as WorkflowInstance);
    const who = await addMember(company);
    const year = new Date().getUTCFullYear();
    const first = await call(who, "generate_sales_report", { year });
    const second = await call(who, "generate_sales_report", { year });
    expect(second.taskId).toBe(first.taskId);
    expect(create).toHaveBeenCalledTimes(1);
  });
});
