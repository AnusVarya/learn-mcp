import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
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
// short. Every widget must have one: the typecheck fails if a widget is added
// or removed without updating this list.
const DESCRIPTIONS = {
  "orders-table":
    "Stockroom's orders table: the company's individual orders, newest first, with a Load more button. Shown with list_orders.",
  "sales-chart":
    "Stockroom's sales chart: revenue by month (columns) or by product or customer (bars), with the total and buttons to switch. Shown with get_sales_summary.",
  "order-form":
    "Stockroom's order form: pick a customer, products and quantities, see the total and place the order. Opened by open_order_form.",
  "task-status":
    "Stockroom's report card: how far a sales report has got, then the finished report with its total, months, top products and customers. Shown with generate_sales_report, start_sales_report and get_report_status.",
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
