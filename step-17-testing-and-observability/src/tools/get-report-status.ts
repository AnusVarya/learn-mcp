import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { forTenant } from "../db/client";
import { logSafely } from "../db/safe-error";
import { RUN_STOPPED, runState } from "../reports/runs";
import { type VisibleReport, visibleReports } from "../reports/store";
import type { SalesReport } from "../reports/totals";
import { hasRole, type TenantContext } from "../tenant/context";
import { widgetUri } from "../widgets/resources";
import { databaseFailed, toolError } from "./errors";
import { untrusted } from "../shared/untrusted";

// Step 13: how far a yearly sales report has got, what went wrong if something
// did, and a short summary once it's ready.
//
// The answer comes from the report's row in Neon, found for the company and
// person in the tenant context. Only then, and only for an unfinished report,
// is Cloudflare asked whether its run is still alive. Never the other way
// round: a run ID alone doesn't say whose run it is. A report the caller may
// not see gets the same answer as one that doesn't exist.
//
// Step 14: the TaskStatus widget (widgets/task-status/) shows this result, and
// calls this tool itself every few seconds while the report is being made.

const TOP = 5;
const OTHERS = 5;

const GetReportStatusInput = z.strictObject({
  run_id: z
    .uuid()
    .max(36)
    .optional()
    .describe("The run_id generate_sales_report or start_sales_report returned (a task's ID is also its run_id). Leave out to get the user's latest report, plus a short list of the others they can see."),
});

const STATUSES = ["queued", "awaiting_confirmation", "running", "awaiting_approval", "published", "refused", "expired", "cancelled", "failed"] as const;

const Overview = z.object({
  run_id: z.string(),
  status: z.enum(STATUSES),
  period_from: z.string(),
  period_to: z.string(),
  started_by_you: z.boolean(),
  started_at: z.string(),
});

const Ranked = z.array(z.object({ name: z.string(), detail: z.string(), revenue: z.number(), share_percent: z.number() }));
const Month = z.object({ month: z.string(), revenue: z.number() });

const GetReportStatusOutput = Overview.extend({
  finished: z.boolean().describe("true once the report won't change any more: published, refused, expired, cancelled or failed."),
  current_step: z.string().nullable().describe("What it's doing now: wait for confirmation, read orders, save report or wait for approval. null before it starts and once it's over."),
  pages_read: z.number().int().describe("Pages of up to 1,000 orders read so far."),
  orders_to_read: z.number().int().nullable().describe("For a report of more than a year: how many orders it covers. null otherwise."),
  error: z.string().nullable().describe("Why it was refused, expired, cancelled or failed, if it was."),
  saved_at: z.string().nullable().describe("When the figures were saved. Orders added later aren't in the report."),
  finished_at: z.string().nullable(),
  summary: z
    .object({
      currency: z.literal("PKR"),
      total: z.object({ orders: z.number().int(), units: z.number().int(), revenue: z.number() }),
      best_month: Month,
      weakest_month: Month,
      by_month: z.array(Month).describe("Every month's revenue, oldest first."),
      top_products: Ranked.describe(`The ${TOP} products with the most revenue; detail is the category.`),
      top_customers: Ranked.describe(`The ${TOP} customers with the most revenue; detail is the city.`),
    })
    .nullable()
    .describe("Once the report is ready (awaiting_approval or published); null before that."),
  other_reports: z.array(Overview).optional().describe("Only when run_id was left out: other reports the user can see."),
});
type Output = z.infer<typeof GetReportStatusOutput>;

const overview = (r: VisibleReport): z.infer<typeof Overview> => ({
  run_id: r.report_id,
  status: r.status,
  period_from: r.period_from,
  period_to: r.period_to,
  started_by_you: r.started_by_you,
  started_at: r.created_at.toISOString(),
});

function summarize(report: SalesReport): NonNullable<Output["summary"]> {
  const months = report.by_month.map(({ month, revenue }) => ({ month, revenue }));
  const top = (list: SalesReport["by_product"]["top"]) =>
    list.slice(0, TOP).map(({ name, detail, revenue, share_percent }) => ({ name, detail, revenue, share_percent }));
  return {
    currency: report.currency,
    total: report.total,
    best_month: months.reduce((best, m) => (m.revenue > best.revenue ? m : best)),
    weakest_month: months.reduce((worst, m) => (m.revenue < worst.revenue ? m : worst)),
    by_month: months,
    top_products: top(report.by_product.top),
    top_customers: top(report.by_customer.top),
  };
}

export function registerGetReportStatus(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Shows how far a yearly sales report (from generate_sales_report or start_sales_report) has got: its status, the step it's on, what went " +
        "wrong if it failed, and once it's ready a short summary with the total, best and weakest month, and top " +
        `${TOP} products and customers. awaiting_confirmation means a report of more than a year hasn't run yet: tell the user how many orders ` +
        "it covers, and pass on their answer with confirm_sales_report. awaiting_approval means the report is ready and a company admin has to approve it (approve_report). " +
        "Users see the reports they started and published ones; admins see all of their company's. Leave out run_id for " +
        "the user's latest report. If it's still queued or running, wait a little and call again; don't start another. " +
        "In apps that show widgets, the report appears as a card that updates itself, so there one call is enough.",
      inputSchema: GetReportStatusInput,
      outputSchema: GetReportStatusOutput,
      annotations: {
        title: "Check a sales report",
        readOnlyHint: true, // only reads, even when it finds that a run has stopped
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: widgetUri("task-status") } },
    },
    async ({ run_id }) => {
      // Company, user and role from the tenant context, never from the arguments.
      const read = (id: string | null, limit: number) => forTenant(tenant, (db) => visibleReports(db, tenant, hasRole(tenant, "admin"), id, limit));
      let found: VisibleReport[];
      try {
        found = await read(run_id ?? null, run_id ? 1 : OTHERS + 1);
      } catch (error) {
        return databaseFailed("get_report_status", error, "Nothing was changed. Try again in a moment.");
      }
      let report = found[0];
      if (!report) {
        return toolError(
          run_id
            ? `There's no report ${run_id} that this user can see. Check the run_id that start_sales_report returned, or leave it out to see the user's latest report.`
            : "There are no sales reports this user can see yet. start_sales_report starts one.",
        );
      }

      const working = (r: VisibleReport) => r.status === "queued" || r.status === "awaiting_confirmation" || r.status === "running" || r.status === "awaiting_approval";
      let runStopped = false;
      let notStarted = false;
      if (working(report)) {
        try {
          const state = await runState(report.report_id);
          notStarted = state === "missing";
          if (state === "stopped") {
            // The run may have finished since the row was read, so read it
            // again. If it still looks unfinished, the run ended without
            // recording why (Neon was away for its last step too). Say so,
            // rather than "running" for ever.
            report = (await read(report.report_id, 1))[0] ?? report;
            runStopped = working(report);
          }
        } catch (e) {
          // Neon's answer is still the best there is.
          logSafely("get_report_status couldn't ask about the run", e);
        }
      }

      const status = runStopped ? "failed" : report.status;
      const finished = status === "published" || status === "refused" || status === "expired" || status === "cancelled" || status === "failed";
      const result: Output = {
        ...overview(report),
        status,
        finished,
        current_step: finished ? null : report.current_step,
        pages_read: report.pages_read,
        orders_to_read: report.orders_to_read,
        error: runStopped ? RUN_STOPPED : report.status_reason,
        saved_at: report.saved_at?.toISOString() ?? null,
        finished_at: report.finished_at?.toISOString() ?? null,
        summary: report.report && !runStopped ? summarize(report.report) : null,
        ...(run_id ? {} : { other_reports: found.slice(1).map(overview) }),
      };
      return { content: [{ type: "text", text: describe(result, notStarted) }], structuredContent: result };
    },
  );
}

/** A few lines for the model to read; the structured result has the rest. */
function describe(r: Output, notStarted: boolean): string {
  const state = {
    queued: "is queued and hasn't started yet",
    awaiting_confirmation: `covers ${(r.orders_to_read ?? 0).toLocaleString("en-US")} orders and hasn't run yet: the person who started it has to confirm that size (confirm_sales_report)`,
    running: `is running (step: ${r.current_step ?? "start"}, ${r.pages_read} page${r.pages_read === 1 ? "" : "s"} of orders read)`,
    awaiting_approval: "is ready and waiting for a company admin to approve it (approve_report)",
    published: "is published: everyone in the company can see it",
    refused: "was stopped",
    expired: "expired",
    cancelled: "was cancelled",
    failed: "failed",
  }[r.status];
  const lines = [`Report ${r.run_id} for ${r.period_from} to ${r.period_to} ${state}.`];
  if (r.error) lines.push(r.error);
  if (notStarted) lines.push("Its background run is missing. The person who started it can call start_sales_report again for the same year to get it going.");
  else if (r.status === "queued" || r.status === "running") lines.push("If the app shows the report's card, it updates itself. Otherwise call get_report_status again in a little while. Don't start another report.");
  if (r.summary) {
    const s = r.summary;
    const list = (items: z.infer<typeof Ranked>) => items.map((i) => `- ${i.name} (${i.detail}): ${i.revenue} PKR, ${i.share_percent}%`);
    lines.push(
      `Total: ${s.total.revenue} PKR from ${s.total.orders} orders, ${s.total.units} units.`,
      `Best month: ${s.best_month.month} (${s.best_month.revenue} PKR). Weakest: ${s.weakest_month.month} (${s.weakest_month.revenue} PKR).`,
      untrusted("database rows", ["Top products:", ...list(s.top_products), "Top customers:", ...list(s.top_customers)].join("\n")),
    );
  }
  if (r.other_reports && r.other_reports.length > 0) {
    lines.push("Other reports:", ...r.other_reports.map((o) => `- ${o.run_id} (${o.period_from} to ${o.period_to}): ${o.status}`));
  }
  return lines.join("\n");
}
