import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { describeComponents } from "./catalog";
import { WIDGET_HTML } from "./generated/html";

// The widgets, as ui:// resources (MCP Apps). npm run build:widgets turns each
// widgets/<name>/ into one self-contained HTML page in ./generated/html.ts.
//
// A tool shows a widget by naming its URI in _meta.ui.resourceUri (use
// registerAppTool with widgetUri(...)). The host reads the resource, renders
// the page in a sandboxed iframe and passes it the tool's result. A host
// without MCP Apps ignores all of this and shows the tool's text instead.
//
// The pages hold code only, never data: the data comes from the tool result,
// which is scoped to the caller's company like every other tool result. So
// every company is served the same page, and it's safe to cache.

export type WidgetName = keyof typeof WIDGET_HTML;

// What each widget is, for hosts that list resources. The tool descriptions
// (src/tools/) are what the model reads to choose one; these say the same in
// short, followed by the components each is made of (catalog.ts). Every widget
// must have one: the typecheck fails if a widget is added or removed without
// updating this list.
const DESCRIPTIONS = {
  dashboard: `Stockroom's sales dashboard, shown with show_dashboard: the panels the question needs, with buttons to change the period. ${describeComponents("kpi", "chart", "table")}`,
  "orders-table": `Stockroom's orders table, shown with list_orders: newest first, with a Load more button. ${describeComponents("table")}`,
  "sales-chart": `Stockroom's sales chart, shown with get_sales_summary: by month, product or customer, with buttons to switch. ${describeComponents("kpi", "chart")}`,
  "order-form": `Stockroom's order form, opened by open_order_form. ${describeComponents("form")}`,
  "plan-usage": `Stockroom's plan card, shown with get_my_plan: the plan, units used this month and when the count starts again. No checkout in it. ${describeComponents("kpi")}`,
  "task-status": `Stockroom's report card, shown with generate_sales_report, start_sales_report and get_report_status: progress, then the report. ${describeComponents("report")}`,
} as const satisfies Record<WidgetName, string>;

export function widgetUri(name: WidgetName): string {
  return `ui://stockroom/${name}.html`;
}

export function registerWidgetResources(server: McpServer): void {
  for (const name of Object.keys(WIDGET_HTML) as WidgetName[]) {
    const uri = widgetUri(name);
    registerAppResource(
      server,
      name,
      uri,
      { description: DESCRIPTIONS[name] },
      // RESOURCE_MIME_TYPE ("text/html;profile=mcp-app") tells the host to
      // render the page, not show its source.
      async () => ({ contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: WIDGET_HTML[name] }] }),
    );
  }
}
