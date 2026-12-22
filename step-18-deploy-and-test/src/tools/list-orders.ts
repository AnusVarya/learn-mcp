import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import type { TenantContext } from "../tenant/context";
import { forTenant } from "../db/client";
import { decodeCursor, encodeCursor, listOrders, type OrderFilters } from "../sales/orders";
import { markdownTable } from "../sales/results";
import { widgetUri } from "../widgets/resources";
import { databaseFailed, toolError } from "./errors";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

// Free-text filters are short and trimmed: a name or part of one, never a
// paragraph, so a page's filters fit in its cursor.
const SearchText = z.string().trim().min(1).max(100);

const ListOrdersInput = z.strictObject({
  from: z.iso.date().max(10).optional().describe("Only orders on or after this date (YYYY-MM-DD)."),
  to: z.iso.date().max(10).optional().describe("Only orders on or before this date (YYYY-MM-DD)."),
  customer: SearchText.optional().describe(
    "Only this customer's orders: part of the customer's name (any case), or their exact email.",
  ),
  product: SearchText.optional().describe(
    "Only orders that include this product: part of its name (any case). The totals still count every line of the order.",
  ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_LIMIT)
    .default(DEFAULT_LIMIT)
    .describe(`How many orders per page (1 to ${MAX_LIMIT}, default ${DEFAULT_LIMIT}).`),
  cursor: z
    .string()
    .max(1000)
    .optional()
    .describe(
      "Leave out for the first page. For the next page, pass nextCursor from the previous result, with the same filters.",
    ),
});

const Order = z.object({
  order_id: z.string(),
  order_date: z.string().describe("YYYY-MM-DD"),
  customer: z.string(),
  city: z.string(),
  lines: z.number().int().describe("How many different products the order has."),
  units: z.number().int(),
  total: z.number().describe("The order's total, in Pakistani rupees."),
});

const ListOrdersOutput = z.object({
  orders: z.array(Order).describe("This page, newest first."),
  totalMatching: z
    .number()
    .int()
    .nullable()
    .describe("How many orders match the filters in all. Given on the first page only; null on later pages."),
  nextCursor: z.string().nullable().describe("Pass as cursor to get the next page; null when this is the last page."),
});

// Step 9: the result shows as the OrdersTable widget (widgets/orders-table/)
// in hosts that support MCP Apps. registerAppTool is registerTool plus the
// standard _meta.ui.resourceUri link to the widget. Hosts without MCP Apps
// ignore the link and show the text, so the text still carries the rows.
//
// Payload: a page is at most MAX_LIMIT (50) orders of seven short fields,
// a few KB as text and again as structuredContent, far under the roughly
// 130 KB a host keeps of one tool result (build-mcp-app's payload-budgeting).
// The widget pages for more with the cursor instead of asking for everything.
export function registerListOrders(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders",
      description:
        "Shows the user's company's individual orders as a table, newest first, one page at a time: each " +
        "order's number, date, customer, city, number of products, units and total. Use it when the user " +
        "wants to see, find, check or look through orders themselves, such as 'show me this week's orders', " +
        "'what did Gulshan Mart order in March?', 'which orders included basmati rice?' or 'list our latest " +
        "orders'. Narrow it with from and to (YYYY-MM-DD), customer or product. It adds nothing up: for " +
        "totals, trends, rankings or a chart use get_sales_summary, and to place a new order use " +
        "open_order_form. In apps that support it, the result shows as an interactive orders table with a " +
        "Load more button; otherwise the rows come back as text. Money is in Pakistani rupees (PKR).",
      inputSchema: ListOrdersInput,
      outputSchema: ListOrdersOutput,
      annotations: {
        title: "List orders",
        readOnlyHint: true, // fixed SELECTs in a read-only transaction
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: widgetUri("orders-table") } },
    },
    async ({ from, to, customer, product, limit, cursor }) => {
      if (from && to && from > to) {
        return toolError(`'from' (${from}) is after 'to' (${to}). Swap them, or leave one out.`);
      }
      const filters: OrderFilters = { from: from ?? null, to: to ?? null, customer: customer ?? null, product: product ?? null };

      let after: { date: string; id: string } | null = null;
      if (cursor) {
        const decoded = decodeCursor(cursor, filters);
        if (!decoded.ok) {
          return toolError(
            decoded.reason === "different_filters"
              ? "This cursor was made with different filters. Use the same from, to, customer and product as the " +
                  "call that returned it, or leave the cursor out to start again from the first page."
              : "This cursor isn't valid. Pass nextCursor exactly as a previous list_orders result gave it, or " +
                  "leave the cursor out to start from the first page.",
          );
        }
        after = { date: decoded.date, id: decoded.id };
      }

      let page: Awaited<ReturnType<typeof listOrders>>;
      try {
        // The company comes from the tenant context (the verified token), never from the request.
        page = await forTenant(tenant, (db) => listOrders(db, tenant.orgId, filters, after, limit));
      } catch (error) {
        return databaseFailed("list_orders", error, "Nothing was changed. Try the same call again in a moment.");
      }

      const last = page.rows.at(-1);
      const nextCursor = page.hasMore && last ? encodeCursor(last, filters) : null;
      const count = page.totalMatching === null ? "" : `${page.totalMatching} matching order(s). `;
      const shown = page.rows.length === 0 ? "No orders on this page." : `Showing ${page.rows.length}, newest first.`;
      const more = nextCursor ? " More: call list_orders again with the same filters and this nextCursor." : " This is the last page.";
      const text =
        page.totalMatching === 0
          ? "No orders match. If the user expected some, try a wider date range or a shorter part of the name."
          : `${count}${shown}${more}\n\n${markdownTable(page.rows)}${nextCursor ? `\n\nnextCursor: ${nextCursor}` : ""}`;

      return {
        content: [{ type: "text", text }],
        structuredContent: { orders: page.rows, totalMatching: page.totalMatching, nextCursor },
      };
    },
  );
}
