import {
  type CallToolResult,
  CLIENT_CAPABILITIES_META_KEY,
  type ClientCapabilities,
  type InputRequest,
  inputRequired,
  type McpServer,
  MissingRequiredClientCapabilityError,
  ProtocolError,
  ProtocolErrorCode,
  type ServerContext,
} from "@modelcontextprotocol/server";
import * as z from "zod";
import { forTenant } from "../db/client";
import { logSafely } from "../db/safe-error";
import type { TenantContext } from "../tenant/context";
import { monthCount } from "./period";
import { RUN_STOPPED, runState, sendConfirmation, stopRun } from "./runs";
import { PAGE_SIZE } from "./steps";
import { cancelReport, endReport, reportForTask, type TaskReport } from "./store";

// Sales reports as MCP tasks (step 14): the io.modelcontextprotocol/tasks
// extension on top of the step 13 Workflow.
// https://modelcontextprotocol.io/extensions/tasks/overview
//
// One ID, three names: the taskId is the report_id in Neon and the ID of the
// Workflow run. So a task needs no store of its own, and any copy of this
// Worker can answer for it.
//
// A task's state is worked out from the report's row, read for the company
// and person in the verified tenant context. Only then, and only while the
// report is unfinished, is Cloudflare asked whether the run is still alive.
// Never the other way round: a task ID alone doesn't say whose it is.
//
// The task is the making of the report, so it's completed once the report is
// saved. Publishing it to the company is an admin's decision, perhaps days
// later, and no longer part of the task.
//
// A report of more than a year asks first: the task is input_required, with
// a form that states its size, until the answer comes back through tasks/update
// and the waiting run acts on it. The answer needs no sealed requestState: it
// names only the task, and everything it's checked against is on our side.
//
// SDK 2.4.0 has no server support for this extension, so the messages are
// built here. test/report-tasks.test.ts checks them against the extension's
// own schemas.

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

/** How often a client should ask. A report usually takes under a minute, and every poll reads D1 and Neon. */
const POLL_INTERVAL_MS = 5_000;

/** Cloudflare may need a moment before it can find a run it has just created, so a missing one isn't given up on at once. */
const RUN_MAY_BE_MISSING_MS = 60_000;

type TaskBase = {
  taskId: string;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  /** null: kept for good. The report stays in Neon long after Cloudflare forgets its run. */
  ttlMs: null;
  pollIntervalMs: number;
};
export type Task = TaskBase &
  (
    | { status: "working" | "cancelled" }
    | { status: "input_required"; inputRequests: Record<string, InputRequest> }
    | { status: "completed"; result: CallToolResult }
    | { status: "failed"; error: { code: number; message: string } }
  );

/** What this request's client can do. It says so on every request; nothing is remembered. */
function capabilities(ctx: ServerContext): ClientCapabilities | undefined {
  // The SDK has checked the envelope's shape, but its type leaves the keys out.
  const envelope = ctx.mcpReq.envelope as { [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities } | undefined;
  return envelope?.[CLIENT_CAPABILITIES_META_KEY];
}

/** Whether the client can follow a task. */
export const supportsTasks = (ctx: ServerContext) => capabilities(ctx)?.extensions?.[TASKS_EXTENSION] !== undefined;

/** Whether it can show the user a form. Naming no mode at all means forms, the only mode there was at first. */
export function supportsForms(ctx: ServerContext): boolean {
  const elicitation = capabilities(ctx)?.elicitation;
  return elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined);
}

/** Whether it can ask the user to open a link (URL-mode elicitation, step 20). */
export const supportsUrls = (ctx: ServerContext) => capabilities(ctx)?.elicitation?.url !== undefined;

/** The one question a task asks. A key is never used for a second question in the same task. */
const CONFIRM_SIZE = "confirm-size";
const ConfirmSize = z.object({
  confirm: z.boolean().meta({ title: "Generate this report", description: "Yes to read all of these orders. No to cancel the report." }),
});

/** The form that states the report's size. Built from the row, so every poll gives the same one. */
function confirmSize(row: TaskReport): InputRequest {
  const months = monthCount({ from: row.period_from, to: row.period_to });
  return inputRequired.elicit({
    message:
      `This sales report would cover ${months} months, from ${row.period_from} to ${row.period_to}: ` +
      `${(row.orders_to_read ?? 0).toLocaleString("en-US")} orders. A report normally covers one year. Do you want to generate it?`,
    requestedSchema: ConfirmSize,
  });
}

/**
 * The finished report as generate_sales_report's result, the same every time
 * it's read. So it says nothing about approval, which can still change.
 */
function reportResult(row: TaskReport, report: NonNullable<TaskReport["report"]>): CallToolResult {
  const months = report.by_month;
  const best = months.reduce((a, b) => (b.revenue > a.revenue ? b : a));
  const weakest = months.reduce((a, b) => (b.revenue < a.revenue ? b : a));
  const top = (list: typeof report.by_product.top) => list.slice(0, 5).map((i) => `- ${i.name} (${i.detail}): ${i.revenue} PKR, ${i.share_percent}%`);
  const text = [
    `The sales report for ${row.period_from} to ${row.period_to} is ready.`,
    `Total: ${report.total.revenue} PKR from ${report.total.orders} orders, ${report.total.units} units.`,
    `Best month: ${best.month} (${best.revenue} PKR). Weakest: ${weakest.month} (${weakest.revenue} PKR).`,
    "Top products:",
    ...top(report.by_product.top),
    "Top customers:",
    ...top(report.by_customer.top),
    `The rest of the company sees it only once an admin approves it (approve_report with run_id ${row.report_id}). get_report_status says whether that has happened.`,
  ].join("\n");
  return {
    content: [{ type: "text", text }],
    structuredContent: {
      run_id: row.report_id,
      period_from: row.period_from,
      period_to: row.period_to,
      saved_at: row.saved_at?.toISOString() ?? null,
      report,
    },
  };
}

/** How far the reading has got. Until the last page is read, every page was a full one. */
function progress(row: TaskReport): string {
  const read = (row.pages_read * PAGE_SIZE).toLocaleString("en-US");
  return row.orders_to_read === null ? `Reading orders: ${read} read so far.` : `Reading orders: ${read} of about ${row.orders_to_read.toLocaleString("en-US")} read.`;
}

/** What the report's row means as a task. The order matters: a saved report is completed, whatever came later. */
function toTask(row: TaskReport): Task {
  const base = {
    taskId: row.report_id,
    createdAt: row.created_at.toISOString(),
    lastUpdatedAt: (row.saved_at ?? row.finished_at ?? row.updated_at).toISOString(),
    ttlMs: null,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
  const reason = row.status_reason ?? "The report ended without saying why.";

  if (row.report) return { ...base, status: "completed", result: reportResult(row, row.report) };
  switch (row.status) {
    case "queued":
      return { ...base, status: "working", statusMessage: "Waiting to start." };
    case "running":
      return {
        ...base,
        status: "working",
        statusMessage: row.current_step === "save report" ? "Saving the report." : progress(row),
      };
    case "awaiting_confirmation":
      return {
        ...base,
        status: "input_required",
        statusMessage: "Waiting for you to confirm the report's size.",
        inputRequests: { [CONFIRM_SIZE]: confirmSize(row) },
      };
    case "failed":
      // "Too many orders" is the tool's own answer, so the extension has the
      // task complete with it. "failed" is kept for a job that broke.
      if (row.failure_kind === "too_many_orders") {
        return { ...base, status: "completed", result: { isError: true, content: [{ type: "text", text: reason }] } };
      }
      return { ...base, status: "failed", statusMessage: reason, error: { code: ProtocolErrorCode.InternalError, message: reason } };
    default:
      // Cancelled by its starter, not confirmed, or they left the company
      // before it was saved. The reason says which.
      return { ...base, status: "cancelled", statusMessage: reason };
  }
}

const unfinished = (row: TaskReport) => row.report === null && (row.status === "queued" || row.status === "awaiting_confirmation" || row.status === "running");

/**
 * The task as it stands now, or null if this person has no such task.
 *
 * If the run is over but its report still looks unfinished, the run couldn't
 * record its own failure. That is written down here and not only reported,
 * because a task that has failed must stay failed.
 */
export async function readTask(tenant: TenantContext, taskId: string): Promise<Task | null> {
  // Anything but a UUID can't be one of ours, and Postgres would reject it.
  if (!z.uuid().safeParse(taskId).success) return null;
  const read = () => forTenant(tenant, (db) => reportForTask(db, tenant, taskId));
  const row = await read();
  if (!row) return null;

  if (unfinished(row)) {
    let state: Awaited<ReturnType<typeof runState>> = "live";
    try {
      state = await runState(row.report_id);
    } catch (error) {
      // Neon's answer is still the best there is.
      logSafely("tasks/get couldn't ask about the run", error);
    }
    const gone = state === "stopped" || (state === "missing" && Date.now() - row.created_at.getTime() > RUN_MAY_BE_MISSING_MS);
    if (gone) {
      // Changes nothing if the run finished its report after we read the row.
      await forTenant(tenant, (db) => endReport(db, tenant.orgId, row.report_id, "failed", RUN_STOPPED, "run_stopped"), { write: true });
      const settled = await read();
      return settled && toTask(settled);
    }
  }
  return toTask(row);
}

const CANCELLED = "Cancelled by the person who started it.";

/**
 * Cancels the caller's task if its report isn't saved yet, and stops its run.
 *
 * Neon first, then the run. If stopping it fails, the report is cancelled all
 * the same: every later step finds that and writes nothing. And a run is only
 * stopped once its report is cancelled, so one that has just saved its report
 * keeps waiting for an admin's approval.
 */
async function cancelTask(tenant: TenantContext, task: Task): Promise<void> {
  const cancelled = await forTenant(tenant, (db) => cancelReport(db, tenant, task.taskId, CANCELLED), { write: true });
  // Cancelled before: stop the run again, in case that failed the first time.
  if (!cancelled && task.status !== "cancelled") return;
  try {
    await stopRun(task.taskId);
  } catch (error) {
    logSafely("tasks/cancel couldn't stop the run", error);
  }
}

/** What a client sends back for a form: an answer, a refusal, or the form closed without one. */
const FormAnswer = z.discriminatedUnion("action", [
  z.object({ action: z.literal("accept"), content: ConfirmSize }),
  z.object({ action: z.enum(["decline", "cancel"]) }),
]);

/**
 * Passes the starter's answer on to the waiting run, which checks who it's from
 * and their membership again before it acts (confirmIfAllowed in steps.ts).
 * As the extension asks, answers to anything that isn't being asked are ignored.
 */
async function answerTask(tenant: TenantContext, task: Task, responses: Record<string, unknown> | undefined): Promise<void> {
  const response = responses?.[CONFIRM_SIZE];
  if (task.status !== "input_required" || response === undefined) return;
  const answer = FormAnswer.safeParse(response);
  if (!answer.success) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, `The answer to ${CONFIRM_SIZE} doesn't fit its form: send action "accept" with content { "confirm": true or false }, "decline" or "cancel".`);
  }
  await sendConfirmation(tenant, task.taskId, answer.data.action === "accept" && answer.data.content.confirm);
}

/**
 * The handle generate_sales_report answers with. The SDK passes a result type
 * it doesn't know through untouched, but its types don't include this one.
 */
export function taskHandle({ taskId, status, statusMessage, createdAt, lastUpdatedAt, ttlMs, pollIntervalMs }: Task): CallToolResult {
  const handle = { resultType: "task", taskId, status, statusMessage, createdAt, lastUpdatedAt, ttlMs, pollIntervalMs };
  return handle as unknown as CallToolResult;
}

const TaskParams = z.object({ taskId: z.string() });

/** Declares the extension and answers its methods for the caller in `tenant`. Call it once per McpServer, before it connects. */
export function registerReportTasks(mcp: McpServer, tenant: TenantContext): void {
  const { server } = mcp;
  server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });

  /** The caller's task, or the one error every other ID gets: invented, a colleague's or another company's. */
  const find = async (method: string, taskId: string, ctx: ServerContext): Promise<Task> => {
    if (!supportsTasks(ctx)) throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } });
    let task: Task | null;
    try {
      task = await readTask(tenant, taskId);
    } catch (error) {
      // This request failed, not the task: the client can simply ask again.
      logSafely(`${method} failed`, error);
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The task couldn't be read just now. It isn't affected. Try again in a moment.");
    }
    if (!task) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "There's no such task for this user.");
    return task;
  };

  /** Runs what a method does once the task is found. A failure is the request's, never the task's. */
  const attempt = async (method: string, work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      if (error instanceof ProtocolError) throw error;
      logSafely(`${method} failed`, error);
      throw new ProtocolError(ProtocolErrorCode.InternalError, "That didn't reach the task. It's safe to send it again in a moment.");
    }
    return {};
  };

  server.setRequestHandler("tasks/get", { params: TaskParams }, async ({ taskId }, ctx) => {
    const task = await find("tasks/get", taskId, ctx);
    // The form may only go to a client that can show one.
    if (task.status === "input_required" && !supportsForms(ctx)) {
      throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { elicitation: { form: {} } } });
    }
    return task;
  });

  // Both acknowledge with an empty result, and the task changes a moment
  // later: the client sees that on its next tasks/get. The SDK takes
  // inputResponses out of the params and puts them on the context.
  server.setRequestHandler("tasks/update", { params: TaskParams }, async ({ taskId }, ctx) => {
    const task = await find("tasks/update", taskId, ctx);
    return attempt("tasks/update", () => answerTask(tenant, task, ctx.mcpReq.inputResponses));
  });
  server.setRequestHandler("tasks/cancel", { params: TaskParams }, async ({ taskId }, ctx) => {
    const task = await find("tasks/cancel", taskId, ctx);
    return attempt("tasks/cancel", () => cancelTask(tenant, task));
  });
}
