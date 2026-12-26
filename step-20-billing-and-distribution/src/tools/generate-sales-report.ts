import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { needsConfirmation } from "../reports/period";
import { readTask, supportsForms, supportsTasks, taskHandle } from "../reports/tasks";
import type { TenantContext } from "../tenant/context";
import { widgetUri } from "../widgets/resources";
import { databaseFailed } from "./errors";
import { noCharge } from "../usage/limit";
import { beginReport, REPORT_CONFIRM_NOTE, ReportToolInput, startedResult } from "./start-sales-report";

// Step 14: the yearly report as an MCP task. It starts the same Workflow run
// as start_sales_report, and answers in the way the client can use:
//   - it supports the Tasks extension: a task handle, which the app follows
//     with tasks/get (src/reports/tasks.ts) until the report arrives;
//   - it doesn't: what start_sales_report says, with the run_id to pass to
//     get_report_status. A task must never be sent to such a client.
// The server decides on every call, because the client says what it supports
// on every request.

export function registerGenerateSalesReport(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "generate_sales_report",
    {
      title: "Generate a yearly sales report",
      description:
        "Generates a yearly sales report for the user's company: revenue, orders and units by month, product and customer. " +
        "Use this when the user asks for a yearly or annual report. It takes up to a minute in the background. An app that " +
        "supports MCP tasks gets a task and then the finished report by itself. Any other app gets a run_id: call " +
        "get_report_status with it to see how far the report has got. For a quick total, trend, ranking or chart, use " +
        "get_sales_summary instead, which answers at once, and for individual orders list_orders. In apps that show " +
        "widgets the report appears as a card with its total and charts. It can cover up to 3 years (months): the user is asked to " +
        "confirm more than one before it runs. If the user already has an unfinished report for the same " +
        "period, that one is returned and nothing new is started." + REPORT_CONFIRM_NOTE,
      inputSchema: ReportToolInput,
      // No outputSchema: SDK 2.4.0 refuses a task from a tool that has one,
      // because a task handle has no structuredContent to check against it.
      annotations: {
        title: "Generate a yearly sales report",
        readOnlyHint: false, // it records a report and starts background work
        destructiveHint: false, // it only adds; nothing existing is changed or removed
        idempotentHint: false, // once a report is finished, calling again starts another
        openWorldHint: false, // only this company's own data
      },
      // The report's card (widgets/task-status/): progress, then the report.
      _meta: { ui: { resourceUri: widgetUri("task-status") } },
    },
    async (input, ctx) => {
      const begun = await beginReport("generate_sales_report", tenant, input, ctx);
      if (!begun.ok) return begun.error;
      // A long report's task asks a question with a form. A client that can't
      // show one would be stuck with it, so it gets the tools' way too.
      const canFollow = supportsTasks(ctx) && (supportsForms(ctx) || !needsConfirmation(begun.started.period));
      if (!canFollow) return startedResult(begun.started);

      // The extension wants a task to be readable before its handle is sent.
      // Reading it proves that, and gives the handle its dates.
      try {
        const task = await readTask(tenant, begun.started.reportId);
        if (!task) throw new Error("A report that was just started can't be read.");
        // An earlier report for this period that's still waiting for approval is
        // ready now, so there's nothing to wait for.
        const answer = task.status === "completed" ? task.result : taskHandle(task);
        return begun.started.alreadyRunning ? noCharge(answer) : answer;
      } catch (error) {
        return databaseFailed("generate_sales_report", error, "The report may have started. It's safe to call generate_sales_report again in a moment: it never starts the same report twice.");
      }
    },
  );
}
