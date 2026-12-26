import { env } from "cloudflare:workers";
import * as z from "zod";
import { findMembership } from "../auth/membership";
import { planEndedSince } from "../billing/store";
import { forTenant, type TenantContext as DbTenant } from "../db/client";
import { TenantEnvelope } from "../tenant/keys";
import { lookupPlacement } from "../tenant/router";
import { needsConfirmation, type ReportPeriod } from "./period";
import { countOrders, endReport, type FailureKind, findReport, markAwaitingConfirmation, markConfirmed, markPageRead, markRunning, type OrdersPage, type PageCursor, publishReport, readOrdersPage, reportNames, saveReport } from "./store";
import { buildReport, type ReportTotals } from "./totals";

// What each step of the generate_sales_report Workflow does. workflow.ts puts
// them in order; they're kept apart from it so a test can run one twice and
// check that the second time changes nothing.
//
// Cloudflare may run any step more than once: after an error or a timeout, or
// when the Worker stops after the work was done but before its result was
// saved. So each one below has to leave the same state behind however often it
// runs, and says in its comment why it does.

/**
 * What a run is given: whose work it is (the step 7 tenant envelope, from the
 * verified request that started it) and which report. Never anything the model
 * typed. The year comes from the report's own row.
 */
export const ReportParams = z.object({ tenant: TenantEnvelope, reportId: z.uuid() });
export type ReportParams = z.infer<typeof ReportParams>;

/**
 * Whole orders per page, and the most pages one report may read. The free plan
 * allows 50 outside requests in one invocation of a Workflow, and a page uses
 * two database connections (the tenant router's and its own), so 20 pages
 * leaves room for the other steps. That counts a connection as an outside
 * request, the cautious reading: Cloudflare doesn't spell it out for
 * Hyperdrive. 20 pages is 20,000 orders. On the paid plan, raise it.
 */
export const PAGE_SIZE = 1_000;
export const MAX_PAGES = 20;
const MAX_ORDERS = MAX_PAGES * PAGE_SIZE;
export const TOO_MANY = `This company has ${MAX_ORDERS.toLocaleString("en-US")} orders or more in that period, which is too many for one report. Ask for fewer months.`;

/** The company's database, chosen by the step 7 tenant router in every step, never by the run's parameters. */
async function companyDatabase(orgId: string): Promise<DbTenant> {
  const { database } = await lookupPlacement(orgId);
  return { orgId, database };
}

const REMOVED = "Stopped: the person who started this report is no longer a member of the company.";

/** Whether the person who started the report is still in the company, read from D1 now (authority at run time). */
async function starterIsMember({ tenant }: ReportParams): Promise<boolean> {
  return (await findMembership(env.AUTH_DB, tenant.userId, tenant.orgId)) !== null;
}

// Step 20: the plan the report was accepted under may be cancelled while it waits or runs.
const PLAN_ENDED = "Stopped: the company's paid plan ended after this report was requested. Start a new report.";

/** `confirm` is there when the person has to confirm the report's size first (step 14). */
export type Started = { go: true; period: ReportPeriod; confirm?: true } | { go: false; outcome: string };

/**
 * Step "start": finds the report, checks who started it, and marks it running.
 * A report of more than a year (step 14) is counted instead, and marked as
 * waiting for that person to confirm its size. Counting is part of this step,
 * in the same transaction, so it costs no extra connection (see MAX_PAGES).
 *
 * Safe to repeat: it sets the status to a fixed value and only moves a queued
 * report, so the second time changes nothing and gives the same answer: a
 * report already waiting still needs confirming, and a running one doesn't. The
 * period is read from the row, which never changes, not from today's date.
 */
export async function startReport(params: ReportParams): Promise<Started> {
  const { tenant, reportId } = params;
  const db = await companyDatabase(tenant.orgId);
  const found = await forTenant(db, (q) => findReport(q, tenant.orgId, reportId));
  // Row-level security hides another company's report, so it looks missing.
  if (!found || found.created_by !== tenant.userId) {
    console.error({ event: "report.not_found", orgId: tenant.orgId, reportId, requestId: tenant.requestId });
    return { go: false, outcome: "not_found" };
  }
  if (found.status !== "queued" && found.status !== "awaiting_confirmation" && found.status !== "running") return { go: false, outcome: found.status };
  if (!(await starterIsMember(params))) {
    await forTenant(db, (q) => endReport(q, tenant.orgId, reportId, "refused", REMOVED), { write: true });
    return { go: false, outcome: "refused" };
  }
  if (await planEndedSince(tenant.orgId, found.created_at)) {
    await forTenant(db, (q) => endReport(q, tenant.orgId, reportId, "refused", PLAN_ENDED), { write: true });
    return { go: false, outcome: "refused" };
  }
  const period = { from: found.period_from, to: found.period_to };
  if (found.status === "awaiting_confirmation") return { go: true, period, confirm: true };
  if (found.status === "queued" && needsConfirmation(period)) {
    return forTenant(
      db,
      async (q): Promise<Started> => {
        const orders = await countOrders(q, tenant.orgId, period);
        // Don't ask about a report that can't be made. Exactly the limit is
        // too many as well: the last full page would need one more after it.
        if (orders >= MAX_ORDERS) {
          await endReport(q, tenant.orgId, reportId, "failed", TOO_MANY, "too_many_orders");
          return { go: false, outcome: "failed" };
        }
        await markAwaitingConfirmation(q, tenant.orgId, reportId, orders);
        return { go: true, period, confirm: true };
      },
      { write: true },
    );
  }
  await forTenant(db, (q) => markRunning(q, tenant.orgId, reportId), { write: true });
  return { go: true, period };
}

// ---- Confirming a long report (step 14) ----

/**
 * The event that carries the starter's answer, from tasks/update or
 * confirm_sales_report, with the envelope of the verified request that sent it.
 */
export const CONFIRMATION_EVENT = "report-confirmation";
export const ReportConfirmation = z.object({ by: TenantEnvelope, confirm: z.boolean() });
export type ReportConfirmation = z.infer<typeof ReportConfirmation>;

/** The question is for someone in a conversation now, so it doesn't stay open for long. */
export const CONFIRMATION_TIMEOUT = "1 day";

/** Why this answer doesn't let the report run, or null if it does. Read from D1, now. */
async function noGo(params: ReportParams, answer: unknown): Promise<string | null> {
  const parsed = ReportConfirmation.safeParse(answer);
  // The tools only send the starter's own answer, but an event can also be
  // sent from the Cloudflare dashboard, so the run checks who it's from.
  const { orgId, userId } = params.tenant;
  if (!parsed.success || parsed.data.by.orgId !== orgId || parsed.data.by.userId !== userId) {
    return "Cancelled: the answer didn't come from the person who started this report.";
  }
  // Before the answer itself: someone who has left has no say in it.
  if (!(await starterIsMember(params))) return REMOVED;
  return parsed.data.confirm ? null : "Cancelled: the person who started this report chose not to run it.";
}

/**
 * Step "check confirmation": lets the report run, or cancels it. Returns where
 * the report then stands: "running" means go on.
 *
 * The question may have been open for hours, so the starter's membership is
 * read again here, right before the report starts reading the company's sales.
 *
 * Safe to repeat: only a waiting report is set running. If the first attempt
 * did that and its answer was lost, the second finds it running and says so.
 */
export async function confirmIfAllowed(params: ReportParams, answer: unknown): Promise<string> {
  const { tenant, reportId } = params;
  const db = await companyDatabase(tenant.orgId);
  const found = await forTenant(db, (q) => findReport(q, tenant.orgId, reportId));
  const ended = found !== null && (await planEndedSince(tenant.orgId, found.created_at));
  return forTenant(
    db,
    async (q) => {
      const reason = await noGo(params, answer);
      if (ended && !reason) await endReport(q, tenant.orgId, reportId, "refused", PLAN_ENDED);
      else if (reason) await endReport(q, tenant.orgId, reportId, "cancelled", reason);
      else await markConfirmed(q, tenant.orgId, reportId);
      return (await findReport(q, tenant.orgId, reportId))?.status ?? "not_found";
    },
    { write: true },
  );
}

/**
 * Step "mark unconfirmed": nobody answered in time.
 *
 * Safe to repeat: only an unfinished report is changed, so the first reason stays.
 */
export async function cancelUnconfirmed(params: ReportParams): Promise<string> {
  const { tenant, reportId } = params;
  const db = await companyDatabase(tenant.orgId);
  // Someone who was removed can't answer any more: say that, not that they didn't.
  const reason = (await starterIsMember(params)) ? `Cancelled: nobody confirmed this report within ${CONFIRMATION_TIMEOUT}.` : REMOVED;
  await forTenant(db, (q) => endReport(q, tenant.orgId, reportId, "cancelled", reason), { write: true });
  return "cancelled";
}

/**
 * Step "read orders page N": reads and adds up one page.
 *
 * Safe to repeat: the orders are only read, from the same starting point (the
 * cursor the step before saved), and the page count is set to N, not raised by
 * one. A failed attempt leaves nothing: its transaction is rolled back.
 *
 * An order added meanwhile, dated in a page not read yet, is included. That's
 * still safe: only the attempt that succeeds is kept, never both.
 */
export async function readPage(params: ReportParams, period: ReportPeriod, page: number, after: PageCursor | null): Promise<OrdersPage> {
  const { tenant, reportId } = params;
  const db = await companyDatabase(tenant.orgId);
  return forTenant(
    db,
    async (q) => {
      const read = await readOrdersPage(q, tenant.orgId, period, after, PAGE_SIZE);
      await markPageRead(q, tenant.orgId, reportId, page, read.next === null);
      return read;
    },
    { write: true },
  );
}

/**
 * Step "save report": puts the names in and writes the report to Neon.
 *
 * Safe to repeat: it updates the report's one row, and only while it's
 * running, so it can never make a second report. If an earlier attempt saved
 * it but its answer was lost, this one matches no row, finds the report
 * already saved and answers the same.
 *
 * Saving is a write on someone's behalf, so their membership is checked again
 * right before it: the run may have taken a while.
 */
export async function saveFinishedReport(params: ReportParams, totals: ReportTotals): Promise<string> {
  const { tenant, reportId } = params;
  const db = await companyDatabase(tenant.orgId);
  const found = await forTenant(db, (q) => findReport(q, tenant.orgId, reportId));
  if (!(await starterIsMember(params))) {
    await forTenant(db, (q) => endReport(q, tenant.orgId, reportId, "refused", REMOVED), { write: true });
  } else if (found?.status === "running" && (await planEndedSince(tenant.orgId, found.created_at))) {
    // Only a report still being made: one an earlier attempt saved stays saved.
    await forTenant(db, (q) => endReport(q, tenant.orgId, reportId, "refused", PLAN_ENDED), { write: true });
  } else {
    const saved = await forTenant(
      db,
      async (q) => {
        const ids = (list: { key: string }[]) => list.map((t) => t.key);
        const names = await reportNames(q, tenant.orgId, ids(totals.products.top), ids(totals.customers.top));
        return saveReport(q, tenant.orgId, reportId, buildReport(totals, names.products, names.customers));
      },
      { write: true },
    );
    if (saved) return "awaiting_approval";
  }
  // Nothing was saved just now: say where the report really stands.
  return (await forTenant(db, (q) => findReport(q, tenant.orgId, reportId)))?.status ?? "not_found";
}

// ---- Approval ----

/**
 * The event approve_report sends and the run waits for. It carries the
 * approver's tenant envelope, from the verified request that approved it.
 */
export const APPROVAL_EVENT = "report-approval";
export const ReportApproval = z.object({ approver: TenantEnvelope });
export type ReportApproval = z.infer<typeof ReportApproval>;

/** Long enough to cover a weekend, short enough that old figures aren't published weeks later. */
export const APPROVAL_TIMEOUT = "3 days";

/** Why this report may not be published right now, or null if it may. Read from D1, now. */
async function refusal({ tenant }: ReportParams, approval: unknown): Promise<string | null> {
  const parsed = ReportApproval.safeParse(approval);
  // approve_report never sends such an event, but one can also be sent from
  // the Cloudflare dashboard, so the run doesn't take its word for anything.
  if (!parsed.success || parsed.data.approver.orgId !== tenant.orgId) {
    return "Not published: the approval didn't come from an admin of this company.";
  }
  const approver = await findMembership(env.AUTH_DB, parsed.data.approver.userId, tenant.orgId);
  if (!approver) return "Not published: the person who approved it is no longer a member of the company.";
  if (approver.role !== "admin") return "Not published: the person who approved it is no longer an admin of the company.";
  if (!(await findMembership(env.AUTH_DB, tenant.userId, tenant.orgId))) {
    return "Not published: the person who started this report is no longer a member of the company.";
  }
  return null;
}

/**
 * Step "publish": checks both people again, then publishes or refuses.
 *
 * The approval may have been given by someone who lost the right a moment
 * later, and the report may have waited for days. So both rights are read
 * from the membership table here, with the database connection already open
 * and nothing left to do but the one UPDATE.
 *
 * Safe to repeat: only a report still awaiting approval is changed. If the
 * first attempt published it but its answer was lost, the second changes
 * nothing, even if the approver has been demoted since, and reports where it
 * really stands.
 */
export async function publishIfAllowed(params: ReportParams, approval: unknown): Promise<string> {
  const { tenant, reportId } = params;
  const db = await companyDatabase(tenant.orgId);
  return forTenant(
    db,
    async (q) => {
      const refused = await refusal(params, approval);
      if (refused) await endReport(q, tenant.orgId, reportId, "refused", refused);
      // Parsed by refusal() already: anything unreadable was refused there.
      else await publishReport(q, tenant.orgId, reportId, ReportApproval.parse(approval).approver.userId);
      return (await findReport(q, tenant.orgId, reportId))?.status ?? "not_found";
    },
    { write: true },
  );
}

/**
 * Step "mark expired": nobody approved it in time.
 *
 * Safe to repeat: only an unfinished report is changed, to a fixed status.
 */
export async function expireReport({ tenant, reportId }: ReportParams): Promise<string> {
  const db = await companyDatabase(tenant.orgId);
  const reason = `Nobody approved this report within ${APPROVAL_TIMEOUT}, so it wasn't published. Start a new report if it's still needed.`;
  await forTenant(db, (q) => endReport(q, tenant.orgId, reportId, "expired", reason), { write: true });
  return "expired";
}

/**
 * Step "mark failed": records why, so the user isn't left waiting.
 *
 * Safe to repeat: only an unfinished report is changed, to a fixed status, so
 * a second time matches no row and the first reason stays.
 */
export async function failReport({ tenant, reportId }: ReportParams, reason: string, kind: FailureKind): Promise<string> {
  const db = await companyDatabase(tenant.orgId);
  await forTenant(db, (q) => endReport(q, tenant.orgId, reportId, "failed", reason, kind), { write: true });
  return "failed";
}
