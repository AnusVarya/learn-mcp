import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { forTenant } from "../db/client";
import { runState, sendConfirmation } from "../reports/runs";
import { reportForTask, type TaskReport } from "../reports/store";
import type { TenantContext } from "../tenant/context";
import { databaseFailed, toolError } from "./errors";
import { checkWriteLimit } from "./rate-limit";

// Step 14: the user's answer about a report of more than a year, for clients
// that can't show the task's form (src/reports/tasks.ts). It sends the waiting
// run the same event as tasks/update, and the run makes the same checks. The
// report's card (widgets/task-status/) calls it too, when the user presses a button.
//
// It works only on a report that is already waiting, so starting a long report
// and confirming it always take two calls, with the user in between.

const ConfirmSalesReportInput = z.strictObject({
  run_id: z.uuid().max(36).describe("The run_id of the report that is awaiting_confirmation, from get_report_status."),
  confirm: z.boolean().describe("The user's own answer: true to generate the report, false to cancel it."),
});

const ConfirmSalesReportOutput = z.object({ run_id: z.string(), status: z.literal("answer_sent"), confirm: z.boolean() });

export function registerConfirmSalesReport(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "confirm_sales_report",
    {
      title: "Confirm a long sales report",
      description:
        "Passes on the user's answer about a sales report of more than a year that is awaiting_confirmation: generate it, " +
        "or cancel it. First tell the user which months and how many orders it covers (get_report_status), and call this " +
        "only with the answer they give. Never confirm on your own initiative. Only the person who started the report can " +
        "answer. An app that shows the question itself, as part of an MCP task, doesn't need this tool.",
      inputSchema: ConfirmSalesReportInput,
      outputSchema: ConfirmSalesReportOutput,
      annotations: {
        title: "Confirm a long sales report",
        readOnlyHint: false, // it starts or cancels the waiting report
        destructiveHint: false, // a cancelled report had read nothing yet, and can be started again
        idempotentHint: true, // the run reads only the first answer
        openWorldHint: false, // only this company's own data
      },
    },
    async ({ run_id, confirm }) => {
      // Step 11: the per-user write limit, before anything else (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;

      let report: TaskReport | null;
      try {
        // The caller's own only. Anyone else's looks like one that doesn't exist.
        report = await forTenant(tenant, (db) => reportForTask(db, tenant, run_id));
      } catch (error) {
        return databaseFailed("confirm_sales_report", error, "Nothing was confirmed. It's safe to try again in a moment.");
      }
      if (!report) return toolError(`This user hasn't started a report ${run_id}. Call get_report_status without a run_id to see the user's latest one.`);
      if (report.status === "queued") return toolError("This report's orders are still being counted. Call get_report_status in a few seconds, and ask the user once it says awaiting_confirmation.");
      if (report.status !== "awaiting_confirmation") return toolError("This report isn't waiting for an answer. Call get_report_status to see where it stands.");

      try {
        if ((await runState(run_id)) !== "live") return toolError("This report's background run has stopped, so it can't go on. start_sales_report starts a new one.");
        await sendConfirmation(tenant, run_id, confirm);
      } catch (error) {
        return databaseFailed("confirm_sales_report", error, "The answer may not have been sent. It's safe to call confirm_sales_report again: only the first answer counts.");
      }
      const text = confirm
        ? `The report is confirmed and now runs in the background. Call get_report_status with run_id ${run_id} to see how far it has got.`
        : `The report is being cancelled. Call get_report_status with run_id ${run_id} to check.`;
      return { content: [{ type: "text", text }], structuredContent: { run_id, status: "answer_sent" as const, confirm } };
    },
  );
}
