import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { forTenant } from "../db/client";
import { runState, sendApproval } from "../reports/runs";
import { type VisibleReport, visibleReports } from "../reports/store";
import { hasRole, type TenantContext } from "../tenant/context";
import { adminOnly, databaseFailed, toolError } from "./errors";
import { checkWriteLimit } from "./rate-limit";
import { CONFIRMATION_NOTE, ConfirmationArgs, requireConfirmation } from "../confirm/confirm";

// Step 13: an admin approves a finished report, so it's published to the whole
// company. The tool only sends the approval to the waiting Workflow run. The
// run publishes it, after checking again that this person is still an admin
// and that whoever started the report is still in the company
// (publishIfAllowed in src/reports/steps.ts).
//
// The role is checked here too, so a member is told straight away. That check
// alone wouldn't be enough: the role can change before the run acts on it.

const ApproveReportInput = z.strictObject({
  run_id: z.uuid().max(36).describe("The run_id of the report to approve, from get_report_status or start_sales_report."),
});

const ApproveReportOutput = z.object({
  run_id: z.string(),
  status: z.literal("approval_sent"),
  period_from: z.string(),
  period_to: z.string(),
});

export function registerApproveReport(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report",
      description:
        "Approves a yearly sales report that is awaiting_approval, so it's published to everyone in the user's company. " +
        "Only company admins may approve, including a report they started themselves. Publishing can't be undone, so call " +
        "this only when the user has clearly asked to approve this report, after showing them its summary from " +
        "get_report_status. Never approve on your own initiative. It's published a few seconds later, in the " +
        "background: call get_report_status to confirm it. A report nobody approves within 3 days expires." + CONFIRMATION_NOTE,
      inputSchema: ApproveReportInput.extend(ConfirmationArgs),
      outputSchema: ApproveReportOutput,
      annotations: {
        title: "Approve a sales report",
        readOnlyHint: false, // it leads to the report being published
        destructiveHint: false, // nothing is changed or removed except who may see the report
        idempotentHint: true, // a second approval of the same report has no further effect
        openWorldHint: false, // only this company's own people see it
      },
    },
    async (args, ctx) => {
      const { run_id } = args;
      // Step 11: the per-user write limit, before anything else (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (!hasRole(tenant, "admin")) return adminOnly("approve sales reports");

      let report: VisibleReport | undefined;
      try {
        // This company's only, from the tenant context: another company's
        // report looks like one that doesn't exist.
        [report] = await forTenant(tenant, (db) => visibleReports(db, tenant, true, run_id, 1));
      } catch (error) {
        return databaseFailed("approve_report", error, "Nothing was approved. It's safe to try again in a moment.");
      }
      if (!report) return toolError(`There's no report ${run_id} that this user can see. Call get_report_status without a run_id to list the reports they can.`);

      switch (report.status) {
        case "awaiting_approval":
          break;
        case "published":
          return toolError("This report is already published, so there's nothing to approve.");
        case "queued":
        case "awaiting_confirmation":
        case "running":
          return toolError("This report isn't ready yet. Wait until get_report_status says awaiting_approval, and show the user its summary before they approve it.");
        default:
          return toolError(`This report can't be approved any more. ${report.status_reason ?? ""} start_sales_report starts a new one.`);
      }

      // Step 16: publishing can't be undone, so the person confirms by typing PUBLISH.
      const confirm = await requireConfirmation(ctx, tenant, {
        tool: "approve_report",
        args,
        summary: `This publishes the sales report for ${report.period_from} to ${report.period_to} (run ${run_id}) to everyone in this company. A published report can't be unpublished.`,
        typeToConfirm: "PUBLISH",
      });
      if (confirm) return confirm;

      try {
        if ((await runState(run_id)) !== "live") {
          return toolError("This report's background run has stopped, so it can't be published. Ask the person who started it to call start_sales_report again for the same year.");
        }
        await sendApproval(tenant, run_id);
      } catch (error) {
        return databaseFailed("approve_report", error, "The approval may not have been sent. It's safe to call approve_report again: approving twice does nothing more.");
      }

      const { period_from, period_to } = report;
      const text =
        `Approval sent for the report on ${period_from} to ${period_to}. It's published in the background within a few ` +
        `seconds, once the run has checked that this user is still an admin and that the person who started it is still in ` +
        `the company. Call get_report_status with run_id ${run_id} to confirm it's published before telling the user so.`;
      return {
        content: [{ type: "text", text }],
        structuredContent: { run_id, status: "approval_sent" as const, period_from, period_to },
      };
    },
  );
}
