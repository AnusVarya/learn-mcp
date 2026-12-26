import { env } from "cloudflare:workers";
import { forTenant } from "../db/client";
import type { TenantContext } from "../tenant/context";
import { tenantEnvelope } from "../tenant/keys";
import type { ReportPeriod } from "./period";
import { APPROVAL_EVENT, CONFIRMATION_EVENT, type ReportApproval, type ReportConfirmation } from "./steps";
import { endReport, recordReport } from "./store";
import { inSpan } from "../observability/spans";

// Starting a report's Workflow run, and asking Cloudflare what became of one.
//
// The report's row in Neon is written first, and the run is created with the
// same ID. If creating the run fails, the row stays queued and nothing is
// lost: the next start_sales_report finds it and creates the run then. Asking
// for an ID that already has a run is harmless, so this can't start two.

// As wrangler.jsonc names this environment's Workflow, for span attributes (step 18: one per environment).
const WORKFLOW = `${env.RESOURCE_PREFIX}-generate-sales-report`;

/** Cloudflare names its errors in the message, such as "(instance.not_found)". */
const isInstanceError = (error: unknown, name: "already_exists" | "not_found" | "cannot_terminate") =>
  error instanceof Error && error.message.includes(`instance.${name}`);

/** Step 17: a span around one call to the Workflows API, naming the run. */
const workflowSpan = <T>(operation: string, reportId: string, work: () => Promise<T>) =>
  inSpan(`workflow.${operation}`, { "workflow.name": WORKFLOW, "workflow.instance_id": reportId }, work);

async function createRun(tenant: TenantContext, reportId: string): Promise<void> {
  try {
    // Whose work it is (the step 7 envelope, from the verified token) and
    // which report. The run reads everything else from Neon itself.
    await workflowSpan("create", reportId, () => env.SALES_REPORTS.create({ id: reportId, params: { tenant: tenantEnvelope(tenant), reportId } }));
  } catch (error) {
    if (!isInstanceError(error, "already_exists")) throw error;
  }
}

/**
 * live: queued, working or waiting. stopped: it ended, one way or another.
 * missing: never created, or finished so long ago that Cloudflare forgot it.
 *
 * Only for a report already found in Neon for this caller: a run ID on its
 * own says nothing about whose run it is.
 */
export async function runState(reportId: string): Promise<"live" | "stopped" | "missing"> {
  try {
    const { status } = await workflowSpan("status", reportId, async () => (await env.SALES_REPORTS.get(reportId)).status());
    return status === "errored" || status === "terminated" || status === "complete" ? "stopped" : "live";
  } catch (error) {
    if (isInstanceError(error, "not_found")) return "missing";
    throw error;
  }
}

/** Why a report is marked failed when its run ended without saying so itself. */
export const RUN_STOPPED = "The report's run stopped before it finished. Start a new report.";

/** Starts a report, or finds the one this person already has under way for the same period. */
export async function startRun(tenant: TenantContext, period: ReportPeriod): Promise<{ reportId: string; alreadyRunning: boolean }> {
  for (let attempt = 1; ; attempt++) {
    const reportId = crypto.randomUUID();
    const active = await forTenant(tenant, (db) => recordReport(db, tenant, reportId, period), { write: true });
    if (!active) {
      await createRun(tenant, reportId);
      return { reportId, alreadyRunning: false };
    }
    const found = { reportId: active.report_id, alreadyRunning: true };
    const state = await runState(active.report_id);
    if (state === "live") return found;
    if (state === "missing") {
      await createRun(tenant, active.report_id);
      return found;
    }
    // Its run is over. If the report still looks unfinished, the run couldn't
    // even record its own failure: close it, so it doesn't block a new one.
    // (One that finished while we were asking isn't touched: it's no longer
    // unfinished, and a run that is over can't change it any more.)
    await forTenant(tenant, (db) => endReport(db, tenant.orgId, active.report_id, "failed", RUN_STOPPED, "run_stopped"), { write: true });
    if (attempt >= 2) throw new Error("Couldn't start a report after closing a stopped one.");
  }
}

/**
 * Sends a run the approval it's waiting for. Only for a report already found
 * in Neon for this admin. Sending it twice is harmless: the run waits for one,
 * and never reads the second.
 */
export async function sendApproval(tenant: TenantContext, reportId: string): Promise<void> {
  const payload: ReportApproval = { approver: tenantEnvelope(tenant) };
  await workflowSpan("send_event", reportId, async () => (await env.SALES_REPORTS.get(reportId)).sendEvent({ type: APPROVAL_EVENT, payload }));
}

/**
 * Sends a run its starter's answer about the report's size (step 14). Only for
 * a report already found in Neon for this person. Sending it twice is
 * harmless: the run waits for one, and never reads the second.
 */
export async function sendConfirmation(tenant: TenantContext, reportId: string, confirm: boolean): Promise<void> {
  const payload: ReportConfirmation = { by: tenantEnvelope(tenant), confirm };
  await workflowSpan("send_event", reportId, async () => (await env.SALES_REPORTS.get(reportId)).sendEvent({ type: CONFIRMATION_EVENT, payload }));
}

/**
 * Stops a cancelled report's run where it is (step 14). Only after the report
 * was marked cancelled in Neon for this person. A run that is already over has
 * nothing to stop.
 */
export async function stopRun(reportId: string): Promise<void> {
  try {
    await workflowSpan("terminate", reportId, async () => (await env.SALES_REPORTS.get(reportId)).terminate());
  } catch (error) {
    if (!isInstanceError(error, "not_found") && !isInstanceError(error, "cannot_terminate")) throw error;
  }
}
