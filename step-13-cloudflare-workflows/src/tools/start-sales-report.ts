import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { reportPeriod } from "../reports/period";
import { startRun } from "../reports/runs";
import type { TenantContext } from "../tenant/context";
import { databaseFailed, toolError } from "./errors";
import { checkWriteLimit } from "./rate-limit";

// Step 13: starts the generate_sales_report Workflow and answers straight away
// with the run's ID. The Workflow reads the year, adds it up and saves the
// report in the background; get_report_status says how far it has got.
//
// Any member may start one: it only adds up sales they can already read with
// get_sales_summary. Publishing it to the company is an admin's decision.

const StartSalesReportInput = z.object({
  year: z
    .number()
    .int()
    .min(2000)
    .max(2100)
    .optional()
    .describe("A calendar year, such as 2026. Leave out for the last 12 complete months, which is what 'the past year' or 'our yearly report' usually means."),
});

const StartSalesReportOutput = z.object({
  run_id: z.string().describe("Pass this to get_report_status to see how far the report has got."),
  already_running: z.boolean().describe("true when the user already had an unfinished report for this year, so no new one was started and run_id is that one's."),
  period_from: z.string(),
  period_to: z.string(),
});

export function registerStartSalesReport(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a yearly sales report",
      description:
        "Starts a yearly sales report for the user's company: revenue, orders and units by month, product and customer. " +
        "It's built in the background, usually within a minute, so this returns a run_id straight away and not the " +
        "report. Then call get_report_status with that run_id. The finished report waits for a company admin's approval " +
        "before the rest of the company can see it. Use this when the user asks for a yearly or annual report. For a quick " +
        "total, trend, ranking or chart, use get_sales_summary instead, which answers at once. If the user already has " +
        "an unfinished report for the same year, that one's run_id is returned and nothing new is started.",
      inputSchema: StartSalesReportInput,
      outputSchema: StartSalesReportOutput,
      annotations: {
        title: "Start a yearly sales report",
        readOnlyHint: false, // it records a report and starts background work
        destructiveHint: false, // it only adds; nothing existing is changed or removed
        idempotentHint: false, // once a report is finished, calling again starts another
        openWorldHint: false, // only this company's own data
      },
    },
    async ({ year }) => {
      // Step 11: the per-user write limit, before anything else (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;

      const now = new Date();
      if (year !== undefined && year > now.getUTCFullYear()) {
        return toolError(`${year} hasn't started yet, so there are no sales to report. Use ${now.getUTCFullYear()} or earlier, or leave year out for the last 12 complete months.`);
      }
      // Worked out once, here, and kept on the report's row: the Workflow
      // reads it from there, so a retry on another day can't change it.
      const period = reportPeriod(now, year);

      let started: Awaited<ReturnType<typeof startRun>>;
      try {
        started = await startRun(tenant, period);
      } catch (error) {
        return databaseFailed("start_sales_report", error, "The report may not have started. It's safe to call start_sales_report again in a moment: it never starts the same report twice.");
      }

      const { reportId, alreadyRunning } = started;
      const text =
        (alreadyRunning
          ? `The user already has an unfinished report for ${period.from} to ${period.to}, so no new one was started. Its run_id is ${reportId}. `
          : `Started the sales report for ${period.from} to ${period.to}. Its run_id is ${reportId}. `) +
        `It's built in the background. Call get_report_status with run_id ${reportId} to see how far it has got.`;
      return {
        content: [{ type: "text", text }],
        structuredContent: { run_id: reportId, already_running: alreadyRunning, period_from: period.from, period_to: period.to },
      };
    },
  );
}
