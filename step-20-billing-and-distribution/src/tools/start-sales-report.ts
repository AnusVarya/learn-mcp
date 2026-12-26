import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { CallToolResult, InputRequiredResult, McpServer, ServerContext } from "@modelcontextprotocol/server";
import * as z from "zod";
import { MAX_MONTHS, needsConfirmation, type ReportPeriod, reportPeriod } from "../reports/period";
import { startRun } from "../reports/runs";
import type { TenantContext } from "../tenant/context";
import { ConfirmationArgs } from "../confirm/confirm";
import { confirmLargeUse } from "../usage/confirm-large";
import { noCharge } from "../usage/limit";
import { reportUnits } from "../usage/units";
import { widgetUri } from "../widgets/resources";
import { databaseFailed, toolError } from "./errors";
import { checkWriteLimit } from "./rate-limit";

// Step 13: starts the generate_sales_report Workflow and answers straight away
// with the run's ID. The Workflow reads the year, adds it up and saves the
// report in the background; get_report_status says how far it has got.
//
// Any member may start one: it only adds up sales they can already read with
// get_sales_summary. Publishing it to the company is an admin's decision.
//
// Step 14: generate_sales_report starts the same run and answers with an MCP
// task. This tool stays for clients that can't follow one, and both share
// beginReport below.

export const StartSalesReportInput = z.strictObject({
  year: z
    .number()
    .int()
    .min(2000)
    .max(2100)
    .optional()
    .describe("A calendar year, such as 2026. Leave out for the last 12 complete months, which is what 'the past year' or 'our yearly report' usually means."),
  months: z
    .number()
    .int()
    .min(12)
    .max(MAX_MONTHS)
    .optional()
    .describe(
      "Only when the user asks for more than a year: how many months to cover, counted from January of year, or the last complete months if year is left out. " +
        "For example year 2025 and months 24 covers 2025 and 2026. The user is asked to confirm a report of more than 12 months before it runs.",
    ),
});

/** The input the model sees: the two-call confirmation fields are for clients without forms. */
export const ReportToolInput = StartSalesReportInput.extend(ConfirmationArgs);

export const REPORT_CONFIRM_NOTE =
  " On a plan where a report is a large share of the month's units, it asks the user to confirm first. If the client " +
  "can't show forms, the first call returns 'Nothing has been done yet' with a confirmation: show the user the summary, " +
  "ask them to type the word it names, then call again with the same arguments plus confirmation and typed_confirmation.";

const StartSalesReportOutput = z.object({
  run_id: z.string().describe("Pass this to get_report_status to see how far the report has got."),
  already_running: z.boolean().describe("true when the user already had an unfinished report for this period, so no new one was started and run_id is that one's."),
  period_from: z.string(),
  period_to: z.string(),
  needs_confirmation: z.boolean().describe("true for a report of more than a year: it waits until the user confirms its size (confirm_sales_report)."),
});

export type StartedReport = { reportId: string; alreadyRunning: boolean; period: ReportPeriod };

/**
 * Starts the report, or finds the one already under way, for either tool.
 * `tool` is the one that was called, so an error names the right one to retry.
 */
export async function beginReport(
  tool: "start_sales_report" | "generate_sales_report",
  tenant: TenantContext,
  args: z.infer<typeof ReportToolInput>,
  ctx: ServerContext,
): Promise<{ ok: true; started: StartedReport } | { ok: false; error: CallToolResult | InputRequiredResult }> {
  const { year, months } = args;
  // Step 11: the per-user write limit, before anything else (src/tools/rate-limit.ts).
  const limited = await checkWriteLimit(tenant);
  if (limited) return { ok: false, error: limited };

  const now = new Date();
  if (year !== undefined && year > now.getUTCFullYear()) {
    return {
      ok: false,
      error: toolError(`${year} hasn't started yet, so there are no sales to report. Use ${now.getUTCFullYear()} or earlier, or leave year out for the last 12 complete months.`),
    };
  }
  // Worked out once, here, and kept on the report's row: the Workflow
  // reads it from there, so a retry on another day can't change it.
  const period = reportPeriod(now, year, months);
  if (year !== undefined && period.to > `${now.getUTCFullYear()}-12-31`) {
    return {
      ok: false,
      error: toolError(`${months} months from January ${year} would end on ${period.to}, in a year that hasn't started yet. Ask for fewer months, or leave year out for the last ${months} complete months.`),
    };
  }
  try {
    // Step 20: a report that takes a large share of the plan is confirmed first.
    const ask = await confirmLargeUse(ctx, tenant, { tool, args, units: reportUnits(months), what: `This sales report (${period.from} to ${period.to})` });
    if (ask) return { ok: false, error: ask };
    return { ok: true, started: { ...(await startRun(tenant, period)), period } };
  } catch (error) {
    return {
      ok: false,
      error: databaseFailed(tool, error, `The report may not have started. It's safe to call ${tool} again in a moment: it never starts the same report twice.`),
    };
  }
}

/** The answer for a client that checks on the report with get_report_status. */
export function startedResult({ reportId, alreadyRunning, period }: StartedReport) {
  const long = needsConfirmation(period);
  const text =
    (alreadyRunning
      ? `The user already has an unfinished report for ${period.from} to ${period.to}, so no new one was started. Its run_id is ${reportId}. `
      : `Started the sales report for ${period.from} to ${period.to}. Its run_id is ${reportId}. `) +
    (long
      ? `It covers more than a year, so it doesn't run until the user confirms its size. Call get_report_status with run_id ${reportId} for the number of orders, ask the user, and pass on their answer with confirm_sales_report. If the app shows the report's card, the user can answer there instead.`
      : `It's built in the background. If the app shows the report's card, the card follows it. Otherwise call get_report_status with run_id ${reportId} to see how far it has got.`);
  const result = {
    content: [{ type: "text" as const, text }],
    structuredContent: { run_id: reportId, already_running: alreadyRunning, period_from: period.from, period_to: period.to, needs_confirmation: long },
  };
  return alreadyRunning ? noCharge(result) : result;
}

export function registerStartSalesReport(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "start_sales_report",
    {
      title: "Start a yearly sales report",
      description:
        "Starts a yearly sales report for the user's company: revenue, orders and units by month, product and customer. " +
        "It's built in the background, usually within a minute, so this returns a run_id straight away and not the " +
        "report. Then call get_report_status with that run_id. The finished report waits for a company admin's approval " +
        "before the rest of the company can see it. Prefer generate_sales_report, which makes the same report and can follow " +
        "it as a task; use this one if that isn't available. For a quick " +
        "total, trend, ranking or chart, use get_sales_summary instead, which answers at once. In apps that show widgets " +
        "the report appears as a card with its total and charts. If the user already has " +
        "an unfinished report for the same period, that one's run_id is returned and nothing new is started." + REPORT_CONFIRM_NOTE,
      inputSchema: ReportToolInput,
      outputSchema: StartSalesReportOutput,
      annotations: {
        title: "Start a yearly sales report",
        readOnlyHint: false, // it records a report and starts background work
        destructiveHint: false, // it only adds; nothing existing is changed or removed
        idempotentHint: false, // once a report is finished, calling again starts another
        openWorldHint: false, // only this company's own data
      },
      _meta: { ui: { resourceUri: widgetUri("task-status") } },
    },
    async (input, ctx) => {
      const begun = await beginReport("start_sales_report", tenant, input, ctx);
      return begun.ok ? startedResult(begun.started) : begun.error;
    },
  );
}
