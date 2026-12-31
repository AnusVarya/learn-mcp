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
// short (catalog.ts has a line for each shared component). Every widget
// must have one: the typecheck fails if a widget is added or removed without
// updating this list.
const DESCRIPTIONS = {
  "inventory-dashboard":
    "The whole stockroom at a glance, for 'how are we doing?' and 'what needs attention?'. " +
    describeComponents("kpi", "chart"),
  "plan-usage": "The company's plan and this month's usage, for 'what plan are we on?'. No payment inside it. " + describeComponents("kpi"),
  "purchase-order": "One purchase order's progress, for 'where is PO 14?', with receiving a delivery.",
  "reorder-form": "A new purchase order, prefilled with what is low, for wanting to order or restock. " + describeComponents("form"),
  "stock-table": "Stock on hand and on order by product, for 'what's running low?'. " + describeComponents("table"),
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
      { description: (DESCRIPTIONS as Record<string, string>)[name] },
      // RESOURCE_MIME_TYPE ("text/html;profile=mcp-app") tells the host to
      // render the page, not show its source.
      async () => ({ contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: WIDGET_HTML[name] }] }),
    );
  }
}
