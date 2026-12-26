import type { Client as McpClient } from "@modelcontextprotocol/client";
import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { copyDemoCompany } from "../scripts/seed-demo";
import type { TenantContext } from "../src/tenant/context";
import { connect } from "./helpers";
import { asOwnerFor } from "./pg";
import { addMember, type Company } from "./report-helpers";

// start_sales_report and get_report_status (step 13), called through MCP. The
// year is 2026 in every call, so the results don't depend on today's date: the
// sample data has 163 orders in it (its other 12 are in December 2025).

const id = crypto.randomUUID().slice(0, 8);
const company: Company = { orgId: `rtools-${id}`, tier: "shared", database: "shared" };
const other: Company = { orgId: `rtools-o-${id}`, tier: "shared", database: "shared" };

type ToolResult = { isError?: boolean; content?: unknown; structuredContent?: unknown };
type Started = { run_id: string; already_running: boolean; period_from: string; period_to: string };
type Status = {
  run_id: string;
  status: string;
  finished: boolean;
  current_step: string | null;
  error: string | null;
  summary: { total: { orders: number }; top_products: unknown[]; top_customers: unknown[]; best_month: unknown } | null;
  other_reports?: Array<{ run_id: string }>;
};
const text = (result: ToolResult) => (result.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n");

const clients: McpClient[] = [];
const toolsFor = async (who: TenantContext) => {
  const client = await connect(who);
  clients.push(client);
  const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as ToolResult;
  return {
    client,
    start: (args: Record<string, unknown> = { year: 2026 }) => call("start_sales_report", args),
    status: (args: Record<string, unknown> = {}) => call("get_report_status", args),
  };
};
const started = (r: ToolResult) => {
  expect(r.isError, text(r)).toBeFalsy();
  return r.structuredContent as Started;
};
const status = (r: ToolResult) => {
  expect(r.isError, text(r)).toBeFalsy();
  return r.structuredContent as Status;
};

beforeAll(() => asOwnerFor(company.orgId, (db) => copyDemoCompany(db, company.orgId)));
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
});

describe("the report tools", () => {
  it("are annotated as what they are", async () => {
    const { client } = await toolsFor(await addMember(company));
    const { tools } = await client.listTools();
    const annotations = (name: string) => tools.find((t) => t.name === name)?.annotations;
    expect(annotations("start_sales_report")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(annotations("get_report_status")).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  });

  it("start a report at once, follow it to a summary, and don't start it twice", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const create = vi.spyOn(env.SALES_REPORTS, "create");
    const who = await addMember(company);
    const me = await toolsFor(who);
    const first = started(await me.start());
    expect(first).toMatchObject({ already_running: false, period_from: "2026-01-01", period_to: "2026-12-31" });

    // The run was given the tenant envelope and the report's ID, and nothing else.
    expect(create.mock.calls[0]![0]).toEqual({
      id: first.run_id,
      params: { reportId: first.run_id, tenant: { orgId: who.orgId, userId: who.userId, requestId: who.requestId } },
    });

    await (await runs.get())[0]!.waitForStepResult({ name: "save report" });
    const done = status(await me.status({ run_id: first.run_id }));
    expect(done).toMatchObject({ status: "awaiting_approval", finished: false, current_step: "wait for approval", error: null });
    expect(done.summary!.total.orders).toBe(163);
    expect(done.summary!.top_products).toHaveLength(5);
    expect(done.summary!.top_customers).toHaveLength(5);

    expect(started(await me.start())).toMatchObject({ run_id: first.run_id, already_running: true });
    expect(create).toHaveBeenCalledTimes(1);
    // With no run_id: the user's own latest.
    expect(status(await me.status()).run_id).toBe(first.run_id);
  });

  it("say a run that stopped without a word has failed, and let a new one start", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    await runs.modifyAll(async (m) => {
      await m.mockStepResult({ name: "start" }, { go: false, outcome: "stopped by the test" });
    });
    const me = await toolsFor(await addMember(company));
    const first = started(await me.start());
    await (await runs.get())[0]!.waitForStatus("complete");

    const stopped = await me.status({ run_id: first.run_id });
    expect(status(stopped)).toMatchObject({ status: "failed", finished: true, summary: null });
    expect(text(stopped)).toMatch(/run stopped before it finished/);

    const second = started(await me.start());
    expect(second.already_running).toBe(false);
    expect(second.run_id).not.toBe(first.run_id);
  });

  it("pick up a report whose run couldn't be created, with the same ID", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    await runs.modifyAll(async (m) => {
      await m.mockStepResult({ name: "start" }, { go: false, outcome: "stopped by the test" });
    });
    const me = await toolsFor(await addMember(company));
    const create = vi.spyOn(env.SALES_REPORTS, "create").mockRejectedValueOnce(new Error("Workflows is away"));
    const failed = await me.start();
    expect(failed.isError).toBe(true);
    expect(text(failed)).toMatch(/safe to call start_sales_report again/);
    const recordedId = create.mock.calls[0]![0]!.id;

    const waiting = await me.status();
    expect(status(waiting)).toMatchObject({ run_id: recordedId, status: "queued" });
    expect(text(waiting)).toMatch(/call start_sales_report again/);

    expect(started(await me.start()).run_id).toBe(recordedId);
  });

  it("refuse a year that hasn't started", async () => {
    const me = await toolsFor(await addMember(company));
    const result = await me.start({ year: new Date().getUTCFullYear() + 1 });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/hasn't started yet/);
  });
});

describe("who may see a report", () => {
  it("is its starter and their company's admins, then the whole company once published, and never another company", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const starter = await toolsFor(await addMember(company));
    const colleague = await toolsFor(await addMember(company));
    const admin = await toolsFor(await addMember(company, "admin"));
    const outsider = await toolsFor(await addMember(other, "admin"));

    const { run_id } = started(await starter.start());
    await (await runs.get())[0]!.waitForStepResult({ name: "save report" });

    const refused = async (who: typeof starter) => {
      const real = await who.status({ run_id });
      const unknownId = crypto.randomUUID();
      const unknown = await who.status({ run_id: unknownId });
      expect(real.isError).toBe(true);
      // Word for word the answer for a report that doesn't exist.
      expect(text(real).replace(run_id, "<id>")).toBe(text(unknown).replace(unknownId, "<id>"));
    };

    expect(status(await starter.status({ run_id })).summary).not.toBeNull();
    expect(status(await admin.status({ run_id })).summary).not.toBeNull();
    await refused(colleague);
    await refused(outsider);

    // Published here directly; test/report-approval.test.ts does it with approve_report.
    await asOwnerFor(company.orgId, (db) =>
      db.query(
        "UPDATE sales_reports SET status = 'published', current_step = NULL, approved_by = 'an-admin', finished_at = now() WHERE org_id = $1 AND report_id = $2",
        [company.orgId, run_id],
      ),
    );
    expect(status(await colleague.status({ run_id }))).toMatchObject({ status: "published", finished: true });
    await refused(outsider);
    const nothing = await outsider.status();
    expect(nothing.isError).toBe(true);
    expect(text(nothing)).not.toContain(run_id);
  });
});
