import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { logSafely, safeErrorFields } from "../db/safe-error";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  cancelUnconfirmed,
  confirmIfAllowed,
  CONFIRMATION_EVENT,
  CONFIRMATION_TIMEOUT,
  expireReport,
  failReport,
  MAX_PAGES,
  publishIfAllowed,
  readPage,
  type ReportApproval,
  type ReportConfirmation,
  ReportParams,
  saveFinishedReport,
  startReport,
  TOO_MANY,
} from "./steps";
import type { ReportPeriod } from "./period";
import type { OrdersPage, PageCursor } from "./store";
import { computeTotals, type PageTotals } from "./totals";
import { inSpan } from "../observability/spans";

// The generate_sales_report Workflow (step 13): a year of sales, read in
// pages, added up, saved to Neon and published once an admin approves it, as
// steps Cloudflare saves one by one. A report of more than a year first waits
// for the person who started it to confirm its size (step 14). If the Worker stops halfway, run() starts again from the top, but every step
// that already finished hands back its saved result instead of running again.
//
// Two rules follow from that:
//   - Anything worth keeping is returned by a step. A plain variable here is
//     rebuilt from those results on every restart.
//   - Code between steps may run many times, so it only decides what's next,
//     from saved results. It never reads the clock, a database or a random
//     number, and step names are fixed (the page number is part of the name).
//
// What each step does, and why it's safe to run twice, is in steps.ts.

/**
 * For steps that reach a database: five retries, after about 10, 20, 40, 80
 * and 160 seconds, so a short outage of Neon or D1 passes by itself. These are
 * Cloudflare's defaults, written out; the timeout is shorter than its 10
 * minutes, because no query here may run longer than a few seconds.
 */
const DATABASE_STEP = {
  retries: { limit: 5, delay: "10 seconds", backoff: "exponential" },
  timeout: "1 minute",
} satisfies WorkflowStepConfig;

const GAVE_UP =
  "The report couldn't be finished: a step kept failing, probably because the database was unavailable. Nothing was published. Start a new report.";

/**
 * Cloudflare keeps a failed step's error and shows it in the dashboard, and a
 * Postgres error can quote a row (src/db/safe-error.ts). So log the safe
 * fields and pass on only those. The step still fails, and is still retried.
 */
async function withSafeErrors<T>(what: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    logSafely(`generate_sales_report: ${what} failed`, error);
    const { code, name } = safeErrorFields(error);
    throw new Error(`${what} failed (${code ?? name ?? "unknown error"})`);
  }
}

/** Runs `work` as a named, saved step with DATABASE_STEP's retries. */
type DatabaseStep = <T extends Rpc.Serializable<T>>(name: string, work: () => Promise<T>) => Promise<T>;

export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<{ status: string }> {
    const parsed = ReportParams.safeParse(event.payload);
    // The run's ID is the report's ID. Anything else wasn't started by this
    // server's own code, and trying again wouldn't change that.
    if (!parsed.success || parsed.data.reportId !== event.instanceId) {
      throw new NonRetryableError("This run's parameters don't name its own report.");
    }
    const params = parsed.data;
    // Step 17: each step's work in a span named for the step and its run, so
    // a slow page read or a failing save shows in the Workflow's trace.
    const stepSpan = <T>(name: string, work: () => Promise<T>) =>
      inSpan("workflow.step", { "workflow.instance_id": event.instanceId, "workflow.step.name": name, "tenant.org_id": params.tenant.orgId }, work);
    const database: DatabaseStep = (name, work) => step.do(name, DATABASE_STEP, () => stepSpan(name, () => withSafeErrors(name, work)));

    try {
      const started = await database("start", () => startReport(params));
      if (started.go && started.confirm) {
        // Like the wait for approval below: nothing runs while it waits.
        let answer: ReportConfirmation;
        try {
          const event = await step.waitForEvent<ReportConfirmation>("wait for confirmation", { type: CONFIRMATION_EVENT, timeout: CONFIRMATION_TIMEOUT });
          answer = event.payload;
        } catch {
          return { status: await database("mark unconfirmed", () => cancelUnconfirmed(params)) };
        }
        const status = await database("check confirmation", () => confirmIfAllowed(params, answer));
        if (status !== "running") return { status };
      }

      // A run that is restarted, or created again, after its report was saved
      // goes straight back to waiting for approval.
      const status = started.go ? await this.build(params, started.period, database, step) : started.outcome;
      if (status !== "awaiting_approval") return { status };

      // The run stops here and Cloudflare unloads it: nothing of ours is in
      // memory or using CPU while it waits. When approve_report sends the
      // event, or the time is up, run() starts from the top again, gets every
      // finished step's saved result, and arrives back at this line.
      let approval: ReportApproval;
      try {
        const event = await step.waitForEvent<ReportApproval>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
        approval = event.payload;
      } catch {
        // waitForEvent throws when the time is up.
        return { status: await database("mark expired", () => expireReport(params)) };
      }
      return { status: await database("publish", () => publishIfAllowed(params, approval)) };
    } catch (error) {
      // A step ran out of retries. Record it for the user, then let the run
      // fail too, so it shows as errored in the Cloudflare dashboard.
      await database("mark failed", () => failReport(params, GAVE_UP, "run_stopped"));
      throw error;
    }
  }

  /** Reads the period page by page, adds it up and saves the report. Returns where the report then stands. */
  private async build(params: ReportParams, period: ReportPeriod, database: DatabaseStep, step: WorkflowStep): Promise<string> {
    const pages: PageTotals[] = [];
    let after: PageCursor | null = null;
    for (let page = 1; ; page++) {
      if (page > MAX_PAGES) return database("mark too large", () => failReport(params, TOO_MANY, "too_many_orders"));
      const from: PageCursor | null = after;
      const read: OrdersPage = await database(`read orders page ${page}`, () => readPage(params, period, page, from));
      pages.push(read.totals);
      if (!read.next) break;
      after = read.next;
    }

    // Safe to repeat: arithmetic on saved results, with no database and no
    // clock, so the same pages always give the same totals.
    const totals = await step.do("compute totals", async () => inSpan("workflow.step", { "workflow.step.name": "compute totals" }, async () => computeTotals(period, pages)));

    return database("save report", () => saveFinishedReport(params, totals));
  }
}
