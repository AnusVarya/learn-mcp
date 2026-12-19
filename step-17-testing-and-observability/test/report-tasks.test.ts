import { CancelTaskResultV2Schema, CreateTaskResultV2Schema, GetTaskResultV2Schema, UpdateTaskResultV2Schema } from "@modelcontextprotocol/ext-tasks/core/v2";
import { introspectWorkflow, introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { copyDemoCompany } from "../scripts/seed-demo";
import { forTenant } from "../src/db/client";
import { CONFIRMATION_EVENT, confirmIfAllowed, failReport, type ReportConfirmation, startReport } from "../src/reports/steps";
import { recordReport } from "../src/reports/store";
import type { TenantContext } from "../src/tenant/context";
import { tenantEnvelope } from "../src/tenant/keys";
import { connect, rpc } from "./helpers";
import { asOwnerFor } from "./pg";
import { addMember, type Company, removeMember } from "./report-helpers";

// Sales reports as MCP tasks (step 14). These tests send the JSON-RPC
// messages themselves, because the SDK's client doesn't follow tasks, and
// check the answers against the extension's own schemas (ext-tasks, core/v2).

const id = crypto.randomUUID().slice(0, 8);
const company: Company = { orgId: `rtasks-${id}`, tier: "shared", database: "shared" };
const other: Company = { orgId: `rtasks-o-${id}`, tier: "shared", database: "shared" };
const dedicated: Company = { orgId: `rtasks-d-${id}`, tier: "dedicated", database: "enterprise" };

const TASKS = "io.modelcontextprotocol/tasks";
const YEAR = { from: "2026-01-01", to: "2026-12-31" };

const generate = (who: TenantContext, options?: { tasks?: boolean }) =>
  rpc(who, "tools/call", { name: "generate_sales_report", arguments: { year: 2026 } }, options);
/** Starts a report and returns its checked task handle. */
async function startTask(who: TenantContext) {
  const { result } = await generate(who);
  return CreateTaskResultV2Schema.parse(result);
}
/** tasks/get, checked against the extension's schema. */
async function getTask(who: TenantContext, taskId: string) {
  const { result, error } = await rpc(who, "tasks/get", { taskId });
  expect(error).toBeUndefined();
  return GetTaskResultV2Schema.parse(result);
}
const setReport = (from: Company, reportId: string, set: string) =>
  asOwnerFor(from.orgId, (db) => db.query(`UPDATE sales_reports SET ${set} WHERE org_id = $1 AND report_id = $2`, [from.orgId, reportId]), from.database);
const row = (from: Company, reportId: string) =>
  asOwnerFor(
    from.orgId,
    async (db) =>
      (
        await db.query<{ status: string; pages_read: number; report: unknown }>("SELECT status, pages_read, report FROM sales_reports WHERE org_id = $1 AND report_id = $2", [
          from.orgId,
          reportId,
        ])
      ).rows[0],
    from.database,
  );
/** A report recorded for this person, with no run behind it. */
async function recorded(who: TenantContext, period = YEAR) {
  const reportId = crypto.randomUUID();
  await forTenant(who, (db) => recordReport(db, who, reportId, period), { write: true });
  return { reportId, params: { reportId, tenant: tenantEnvelope(who) } };
}

const LONG = { from: "2025-01-01", to: "2026-12-31" };
const yes = { action: "accept", content: { confirm: true } };
const no = { action: "accept", content: { confirm: false } };
const answer = (who: TenantContext, taskId: string, response: unknown) => rpc(who, "tasks/update", { taskId, inputResponses: { "confirm-size": response } });

/** A two-year report whose real run waits for its size to be confirmed. */
async function waitingTask(who: TenantContext) {
  const { reportId, params } = await recorded(who, LONG);
  const instance = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
  await env.SALES_REPORTS.create({ id: reportId, params });
  expect(await instance.waitForStepResult({ name: "start" })).toEqual({ go: true, period: LONG, confirm: true });
  return { who, taskId: reportId, params, instance, [Symbol.asyncDispose]: () => instance.dispose() };
}

beforeAll(async () => {
  await asOwnerFor(company.orgId, (db) => copyDemoCompany(db, company.orgId));
  await asOwnerFor(dedicated.orgId, (db) => copyDemoCompany(db, dedicated.orgId), "enterprise");
  await asOwnerFor(dedicated.orgId, (db) =>
    db.query("INSERT INTO public.tenants (org_id, tier, database_binding, reason) VALUES ($1, 'dedicated', 'HYPERDRIVE_ENTERPRISE', 'Task tests')", [dedicated.orgId]),
  );
});
afterEach(() => vi.restoreAllMocks());

describe("a report as a task", () => {
  it("is offered by the server", async () => {
    const { result } = await rpc(await addMember(company), "server/discover");
    expect(result).toMatchObject({ capabilities: { extensions: { [TASKS]: {} } } });
  });

  it("gives a handle at once, whose ID is the Workflow run's, and ends with the report", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const create = vi.spyOn(env.SALES_REPORTS, "create");
    const who = await addMember(company);
    const handle = await startTask(who);
    expect(handle).toMatchObject({ resultType: "task", status: "working", ttlMs: null, pollIntervalMs: 5000 });
    // One ID for the task, the run and the report, and the run carries the caller's envelope.
    expect(create.mock.calls).toEqual([
      [{ id: handle.taskId, params: { reportId: handle.taskId, tenant: { orgId: who.orgId, userId: who.userId, requestId: who.requestId } } }],
    ]);

    await (await runs.get())[0]!.waitForStepResult({ name: "save report" });
    const done = await getTask(who, handle.taskId);
    expect(done).toMatchObject({
      taskId: handle.taskId,
      status: "completed",
      createdAt: handle.createdAt,
      result: { structuredContent: { run_id: handle.taskId, period_from: YEAR.from, period_to: YEAR.to, report: { total: { orders: 163 } } } },
    });
  });

  it("works for a company with its own database", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const who = await addMember(dedicated);
    const { taskId } = await startTask(who);
    await (await runs.get())[0]!.waitForStepResult({ name: "save report" });
    expect(await getTask(who, taskId)).toMatchObject({ status: "completed" });
  });

  it("says what it's doing while it works", async () => {
    // "waiting" stands for a live run: nothing here may ask for a real one.
    vi.spyOn(env.SALES_REPORTS, "get").mockResolvedValue({ status: async () => ({ status: "running" }) } as unknown as WorkflowInstance);
    const who = await addMember(company);
    const { reportId } = await recorded(who);
    expect(await getTask(who, reportId)).toMatchObject({ status: "working", statusMessage: "Waiting to start." });
    await setReport(company, reportId, "status = 'running', current_step = 'read orders', pages_read = 3");
    expect(await getTask(who, reportId)).toMatchObject({ status: "working", statusMessage: "Reading orders: 3,000 read so far." });
    await setReport(company, reportId, "orders_to_read = 5200");
    expect(await getTask(who, reportId)).toMatchObject({ statusMessage: "Reading orders: 3,000 of about 5,200 read." });
    await setReport(company, reportId, "current_step = 'save report'");
    expect(await getTask(who, reportId)).toMatchObject({ status: "working", statusMessage: "Saving the report." });
  });

  it("is the same task when asked for again, and the report itself once that's ready", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const create = vi.spyOn(env.SALES_REPORTS, "create");
    const who = await addMember(company);
    const { taskId } = await startTask(who);
    await (await runs.get())[0]!.waitForStepResult({ name: "save report" });
    const { result } = await generate(who);
    expect(result).toMatchObject({ resultType: "complete", structuredContent: { run_id: taskId } });
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe("how a task ends, and stays", () => {
  it("stays completed with the same result, whatever becomes of the approval", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const who = await addMember(company);
    const { taskId } = await startTask(who);
    await (await runs.get())[0]!.waitForStepResult({ name: "save report" });
    const before = await getTask(who, taskId);
    for (const set of [
      "status = 'expired', status_reason = 'Nobody approved it', current_step = NULL, finished_at = now() + interval '3 days'",
      "status = 'published', status_reason = NULL, approved_by = 'an-admin'",
    ]) {
      await setReport(company, taskId, `${set}, updated_at = now() + interval '3 days'`);
      expect(await getTask(who, taskId)).toEqual(before);
    }
  });

  it("completes with the tool's error when there are too many orders, and fails when the job broke", async () => {
    const who = await addMember(company);
    const tooMany = await recorded(who);
    await failReport(tooMany.params, "Too many orders.", "too_many_orders");
    expect(await getTask(who, tooMany.reportId)).toMatchObject({ status: "completed", result: { isError: true, content: [{ type: "text", text: "Too many orders." }] } });

    const broke = await recorded(who);
    await failReport(broke.params, "It broke.", "run_stopped");
    expect(await getTask(who, broke.reportId)).toMatchObject({ status: "failed", statusMessage: "It broke.", error: { code: -32603, message: "It broke." } });
  });

  it("fails for good when its run stopped without a word", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    await runs.modifyAll(async (m) => {
      await m.mockStepResult({ name: "start" }, { go: false, outcome: "stopped by the test" });
    });
    const who = await addMember(company);
    const { taskId } = await startTask(who);
    await (await runs.get())[0]!.waitForStatus("complete");
    const failed = await getTask(who, taskId);
    expect(failed).toMatchObject({ status: "failed", error: { code: -32603 } });
    expect(await getTask(who, taskId)).toEqual(failed);
    // A new request is a new report, not the failed one brought back.
    expect((await startTask(who)).taskId).not.toBe(taskId);
  });

  it("gives a run Cloudflare can't find yet a minute, then fails", async () => {
    const who = await addMember(company);
    const { reportId } = await recorded(who);
    expect(await getTask(who, reportId)).toMatchObject({ status: "working" });
    await setReport(company, reportId, "created_at = now() - interval '2 minutes'");
    expect(await getTask(who, reportId)).toMatchObject({ status: "failed" });
  });

  it("is cancelled when the person who started it left before it was saved", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const who = await addMember(company);
    const { reportId, params } = await recorded(who);
    await removeMember(who);
    await env.SALES_REPORTS.create({ id: reportId, params });
    await (await runs.get())[0]!.waitForStatus("complete");
    // Over HTTP they'd already get a 403; this context was built before they left.
    expect(await getTask(who, reportId)).toMatchObject({ status: "cancelled", statusMessage: expect.stringMatching(/no longer a member/) });
  });

  it("isn't failed by a database that's away: only that request is", async () => {
    const who = await addMember(company);
    const { reportId } = await recorded(who);
    const away = await rpc({ ...who, database: "NOWHERE" as TenantContext["database"] }, "tasks/get", { taskId: reportId });
    expect(away.error).toMatchObject({ code: -32603, message: expect.stringMatching(/Try again/) });
    expect(await getTask(who, reportId)).toMatchObject({ status: "working" });
  });
});

describe("a report of more than a year", () => {
  it("asks with a form that states its size, and runs once its starter says yes", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const who = await addMember(company);
    const { result } = await rpc(who, "tools/call", { name: "generate_sales_report", arguments: { year: 2025, months: 24 } });
    const { taskId } = CreateTaskResultV2Schema.parse(result);
    const run = (await runs.get())[0]!;
    await run.waitForStepResult({ name: "start" });

    const asked = await getTask(who, taskId);
    expect(asked).toMatchObject({
      status: "input_required",
      inputRequests: {
        "confirm-size": {
          method: "elicitation/create",
          params: {
            mode: "form",
            message: expect.stringMatching(/24 months, from 2025-01-01 to 2026-12-31: 175 orders/),
            requestedSchema: { type: "object", properties: { confirm: { type: "boolean" } }, required: ["confirm"] },
          },
        },
      },
    });
    // Asking twice is the same question, not a second one.
    expect(await getTask(who, taskId)).toEqual(asked);

    UpdateTaskResultV2Schema.parse((await answer(who, taskId, yes)).result);
    await run.waitForStepResult({ name: "save report" });
    const done = await getTask(who, taskId);
    expect(done).toMatchObject({ status: "completed", result: { structuredContent: { period_from: LONG.from, report: { total: { orders: 175 } } } } });
    const { report } = (done as unknown as { result: { structuredContent: { report: { by_month: unknown[] } } } }).result.structuredContent;
    expect(report.by_month).toHaveLength(24);
    // An answer that comes late changes nothing.
    expect((await answer(who, taskId, no)).error).toBeUndefined();
    expect(await getTask(who, taskId)).toEqual(done);
  });

  it.each([
    ["no", no],
    ["decline", { action: "decline" }],
    ["close the form", { action: "cancel" }],
  ])("is cancelled, with nothing read, when they %s", async (_, response) => {
    await using waiting = await waitingTask(await addMember(company));
    const { who, taskId, instance } = waiting;
    await answer(who, taskId, response);
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ status: "cancelled" });
    expect(await getTask(who, taskId)).toMatchObject({ status: "cancelled", statusMessage: expect.stringMatching(/chose not to run it/) });
    expect((await row(company, taskId))!.pages_read).toBe(0);
  });

  it("ignores an answer to something else, refuses one that doesn't fit, and keeps waiting", async () => {
    await using waiting = await waitingTask(await addMember(company));
    const { who, taskId } = waiting;
    expect((await rpc(who, "tasks/update", { taskId, inputResponses: { other: yes } })).error).toBeUndefined();
    for (const bad of [{ action: "accept" }, { action: "accept", content: { confirm: "yes" } }]) {
      expect((await answer(who, taskId, bad)).error, JSON.stringify(bad)).toMatchObject({ code: -32602 });
    }
    expect(await getTask(who, taskId)).toMatchObject({ status: "input_required" });
  });

  // Authority at run time: they were a member when the report was started, and
  // when the request with their answer was let in. They aren't when the run acts on it.
  it("is cancelled when its starter was removed while it waited, even if they said yes", async () => {
    await using waiting = await waitingTask(await addMember(company));
    const { who, taskId, instance } = waiting;
    await removeMember(who);
    await answer(who, taskId, yes);
    await instance.waitForStatus("complete");
    expect(await getTask(who, taskId)).toMatchObject({ status: "cancelled", statusMessage: expect.stringMatching(/no longer a member/) });
    expect(await row(company, taskId)).toMatchObject({ pages_read: 0, report: null });
  });

  it("is cancelled when the run gets an answer from anyone else", async () => {
    const who = await addMember(company);
    const colleague = await addMember(company);
    const mine = tenantEnvelope(who);
    const events: unknown[] = [
      { by: tenantEnvelope(colleague), confirm: true },
      { by: { ...mine, orgId: other.orgId }, confirm: true },
      { confirm: true },
    ];
    for (const payload of events) {
      await using waiting = await waitingTask(who);
      await (await env.SALES_REPORTS.get(waiting.taskId)).sendEvent({ type: CONFIRMATION_EVENT, payload });
      await waiting.instance.waitForStatus("complete");
      expect(await getTask(who, waiting.taskId), JSON.stringify(payload)).toMatchObject({ status: "cancelled", statusMessage: expect.stringMatching(/didn't come from the person/) });
    }
  });

  it("is cancelled when nobody answers, saying why", async () => {
    for (const [removed, reason] of [[false, /within 1 day/], [true, /no longer a member/]] as const) {
      const who = await addMember(company);
      const { reportId, params } = await recorded(who, LONG);
      await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
      await instance.modify(async (m) => {
        await m.forceEventTimeout({ name: "wait for confirmation" });
        // Removed after "start" let them through.
        if (removed) await m.mockStepResult({ name: "start" }, { go: true, period: LONG, confirm: true });
      });
      if (removed) {
        await startReport(params);
        await removeMember(who);
      }
      await env.SALES_REPORTS.create({ id: reportId, params });
      await instance.waitForStatus("complete");
      expect(await getTask(who, reportId)).toMatchObject({ status: "cancelled", statusMessage: expect.stringMatching(reason) });
    }
  });

  it("isn't asked about when it has too many orders to make at all", async () => {
    const big: Company = { orgId: `rtasks-big-${id}`, tier: "shared", database: "shared" };
    const who = await addMember(big);
    await asOwnerFor(big.orgId, async (db) => {
      const { rows } = await db.query<{ c: string }>("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Big', 'big@example.pk', 'Lahore') RETURNING customer_id::text AS c", [big.orgId]);
      await db.query(
        "INSERT INTO orders (org_id, order_id, customer_id, order_date) SELECT $1, 'SO-' || (100000 + n), $2, '2025-01-01'::date + n % 700 FROM generate_series(1, 20000) AS n",
        [big.orgId, rows[0]!.c],
      );
    });
    const { reportId, params } = await recorded(who, LONG);
    expect(await startReport(params)).toEqual({ go: false, outcome: "failed" });
    expect(await getTask(who, reportId)).toMatchObject({ status: "completed", result: { isError: true, content: [{ text: expect.stringMatching(/20,000 orders or more/) }] } });
  });

  it("gives the same answer when its steps run twice", async () => {
    const who = await addMember(company);
    const { reportId, params } = await recorded(who, LONG);
    expect(await startReport(params)).toEqual(await startReport(params));
    const payload: ReportConfirmation = { by: tenantEnvelope(who), confirm: true };
    expect(await confirmIfAllowed(params, payload)).toBe("running");
    expect(await confirmIfAllowed(params, payload)).toBe("running");
    // Started again after that, it has been confirmed: it doesn't ask again.
    expect(await startReport(params)).toEqual({ go: true, period: LONG });
    expect(await row(company, reportId)).toMatchObject({ status: "running" });
  });

  it("can't go past this year", async () => {
    const { result } = await rpc(await addMember(company), "tools/call", { name: "generate_sales_report", arguments: { year: new Date().getUTCFullYear(), months: 18 } });
    expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/hasn't started yet/) }] });
  });
});

describe("cancelling a task", () => {
  const cancel = async (who: TenantContext, taskId: string) => CancelTaskResultV2Schema.parse((await rpc(who, "tasks/cancel", { taskId })).result);
  const byStarter = { status: "cancelled", statusMessage: "Cancelled by the person who started it." };

  it("terminates a run that is waiting for an answer", async () => {
    await using waiting = await waitingTask(await addMember(company));
    const { who, taskId, instance } = waiting;
    await cancel(who, taskId);
    await instance.waitForStatus("terminated");
    const cancelled = await getTask(who, taskId);
    expect(cancelled).toMatchObject(byStarter);
    // It stays cancelled, with nothing left to answer or cancel.
    await answer(who, taskId, yes);
    await cancel(who, taskId);
    expect(await getTask(who, taskId)).toEqual(cancelled);
  });

  it("terminates a run that is reading orders, and lets a new report start", async () => {
    const who = await addMember(company);
    const { reportId, params } = await recorded(who);
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
    // Never succeeds: the run stays in its retries, as in a long read.
    await instance.modify((m) => m.mockStepError({ name: "read orders page 1" }, new Error("Neon is slow")));
    await env.SALES_REPORTS.create({ id: reportId, params });
    await instance.waitForStepResult({ name: "start" });
    await cancel(who, reportId);
    await instance.waitForStatus("terminated");
    expect(await getTask(who, reportId)).toMatchObject(byStarter);
    expect(await row(company, reportId)).toMatchObject({ status: "cancelled", report: null });
    await recorded(who); // the cancelled one is no longer in the way
  });

  it("leaves a completed task, and its run's wait for approval, alone", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const who = await addMember(company);
    const { taskId } = await startTask(who);
    await (await runs.get())[0]!.waitForStepResult({ name: "save report" });
    const done = await getTask(who, taskId);
    const terminate = vi.spyOn(env.SALES_REPORTS, "get");
    await cancel(who, taskId);
    expect(terminate).not.toHaveBeenCalled();
    expect(await getTask(who, taskId)).toEqual(done);
    expect(await row(company, taskId)).toMatchObject({ status: "awaiting_approval" });
  });

  it("is cancelled even if its run can't be stopped just then, and the next cancel stops it", async () => {
    await using waiting = await waitingTask(await addMember(company));
    const { who, taskId, instance } = waiting;
    const real = await env.SALES_REPORTS.get(taskId);
    // readTask asks for the run's status first, then cancelling asks for the run again.
    vi.spyOn(env.SALES_REPORTS, "get").mockResolvedValueOnce(real).mockRejectedValueOnce(new Error("Workflows is away"));
    await cancel(who, taskId);
    expect(await getTask(who, taskId)).toMatchObject(byStarter);
    await cancel(who, taskId);
    await instance.waitForStatus("terminated");
  });
});

describe("whose task it is", () => {
  it("tells everyone but its starter that there's no such task", async () => {
    const who = await addMember(company);
    const { reportId } = await recorded(who);
    const strangers = {
      "another company's admin": await addMember(other, "admin"),
      "the same user in another company": { ...who, orgId: other.orgId },
      "a colleague": await addMember(company),
      "their own admin": await addMember(company, "admin"),
    };
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
      const extra = method === "tasks/update" ? { inputResponses: {} } : {};
      // What an invented ID gets. The others must get exactly the same.
      const invented = await rpc(who, method, { taskId: crypto.randomUUID(), ...extra });
      expect(invented.error, method).toMatchObject({ code: -32602 });
      expect(await rpc(who, method, { taskId: "not-a-uuid", ...extra }), method).toEqual(invented);
      for (const [name, stranger] of Object.entries(strangers)) {
        expect(await rpc(stranger, method, { taskId: reportId, ...extra }), `${method} by ${name}`).toEqual(invented);
      }
    }
  });

  it("lets nobody but its starter answer or cancel it", async () => {
    await using waiting = await waitingTask(await addMember(company));
    const { who, taskId } = waiting;
    for (const stranger of [await addMember(other, "admin"), { ...who, orgId: other.orgId }, await addMember(company), await addMember(company, "admin")]) {
      expect((await answer(stranger, taskId, yes)).error).toMatchObject({ code: -32602 });
      expect((await rpc(stranger, "tasks/cancel", { taskId })).error).toMatchObject({ code: -32602 });
    }
    expect(await getTask(who, taskId)).toMatchObject({ status: "input_required" });
  });
});

describe("a client without Tasks", () => {
  it("is never sent a task: it gets a run_id that get_report_status understands", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const who = await addMember(company);
    const { result } = await generate(who, { tasks: false });
    expect(result).toMatchObject({ resultType: "complete", structuredContent: { already_running: false, period_from: YEAR.from } });
    const { run_id } = result!.structuredContent as { run_id: string };
    await (await runs.get())[0]!.waitForStepResult({ name: "save report" });

    // The official client, which doesn't declare the extension, through the step 13 tools.
    const client = await connect(who);
    const status = await client.callTool({ name: "get_report_status", arguments: { run_id } });
    expect(status.structuredContent).toMatchObject({ run_id, status: "awaiting_approval", summary: { total: { orders: 163 } } });
    const again = await client.callTool({ name: "start_sales_report", arguments: { year: 2026 } });
    expect(again.structuredContent).toMatchObject({ run_id, already_running: true });
    await client.close();
    // The same report, asked for as a task from another app.
    expect(await getTask(who, run_id)).toMatchObject({ status: "completed" });
  });

  it("confirms a long report with confirm_sales_report instead, and only its starter can", async () => {
    await using waiting = await waitingTask(await addMember(company));
    const { who, taskId, instance } = waiting;
    const client = await connect(who);
    const status = async () => (await client.callTool({ name: "get_report_status", arguments: { run_id: taskId } })).structuredContent;
    expect(await status()).toMatchObject({ status: "awaiting_confirmation", finished: false, orders_to_read: 175 });
    // Starting it again doesn't confirm it.
    const again = await client.callTool({ name: "start_sales_report", arguments: { year: 2025, months: 24 } });
    expect(again.structuredContent).toMatchObject({ run_id: taskId, already_running: true, needs_confirmation: true });

    const confirmAs = async (as: TenantContext, confirm: boolean) => {
      const theirs = await connect(as);
      const result = await theirs.callTool({ name: "confirm_sales_report", arguments: { run_id: taskId, confirm } });
      await theirs.close();
      return result;
    };
    for (const stranger of [await addMember(other, "admin"), await addMember(company), await addMember(company, "admin")]) {
      expect(await confirmAs(stranger, true)).toMatchObject({ isError: true });
    }
    expect(await status()).toMatchObject({ status: "awaiting_confirmation" });

    expect((await confirmAs(who, true)).structuredContent).toEqual({ run_id: taskId, status: "answer_sent", confirm: true });
    await instance.waitForStepResult({ name: "save report" });
    const ready = (await status()) as { summary: { total: { revenue: number }; by_month: Array<{ month: string; revenue: number }> } };
    expect(ready).toMatchObject({ status: "awaiting_approval", summary: { total: { orders: 175 } } });
    // What the report's card draws: every month, adding up to the total.
    expect(ready.summary.by_month).toHaveLength(24);
    expect(ready.summary.by_month.reduce((sum, m) => sum + m.revenue, 0)).toBeCloseTo(ready.summary.total.revenue, 2);
    expect(await confirmAs(who, false)).toMatchObject({ isError: true });
    await client.close();
  });

  it("isn't given a long report's task if it can follow tasks but not show a form", async () => {
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const who = await addMember(company);
    const call = (args: Record<string, unknown>) => rpc(who, "tools/call", { name: "generate_sales_report", arguments: args }, { forms: false });
    const { result } = await call({ year: 2025, months: 24 });
    expect(result).toMatchObject({ resultType: "complete", structuredContent: { needs_confirmation: true } });
    await (await runs.get())[0]!.waitForStepResult({ name: "start" });
    const { run_id } = result!.structuredContent as { run_id: string };
    const { status, error } = await rpc(who, "tasks/get", { taskId: run_id }, { forms: false });
    expect(status).toBe(400);
    expect(error).toMatchObject({ code: -32021, data: { requiredCapabilities: { elicitation: { form: {} } } } });
    // A year asks nothing, so it's a task as usual.
    expect((await call({ year: 2026 })).result).toMatchObject({ resultType: "task" });
  });

  it("is told which capability the task methods need", async () => {
    const who = await addMember(company);
    const { reportId } = await recorded(who);
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
      const { status, error } = await rpc(who, method, { taskId: reportId }, { tasks: false });
      expect(status, method).toBe(400);
      expect(error, method).toMatchObject({ code: -32021, data: { requiredCapabilities: { extensions: { [TASKS]: {} } } } });
    }
  });
});

describe("the periods a report may cover (migration 0016)", () => {
  it("are whole months, from one year to three", async () => {
    const who = await addMember(company);
    const record = (from: string, to: string) => forTenant(who, (db) => recordReport(db, who, crypto.randomUUID(), { from, to }), { write: true });
    // Same first day, different length: two reports, so neither finds the other.
    expect(await record("2025-01-01", "2025-12-31")).toBeNull();
    expect(await record("2025-01-01", "2026-06-30")).toBeNull();
    expect(await record("2024-01-01", "2026-12-31")).toBeNull();
    for (const [from, to] of [
      ["2025-01-01", "2025-11-30"],
      ["2025-01-02", "2026-01-31"],
      ["2025-01-01", "2026-06-29"],
      ["2023-12-01", "2026-12-31"],
    ] as const) {
      await expect(record(from, to), `${from} to ${to}`).rejects.toMatchObject({ code: "23514" });
    }
  });
});
