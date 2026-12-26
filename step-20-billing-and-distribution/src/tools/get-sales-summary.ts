import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import type { TenantContext } from "../tenant/context";
import { forTenant } from "../db/client";
import { markdownTable } from "../sales/results";
import { GROUP_BYS, salesSummary } from "../sales/summary";
import { widgetUri } from "../widgets/resources";
import { databaseFailed, toolError } from "./errors";

const DEFAULT_LIMIT = 12;
const MAX_LIMIT = 50;

const SummaryInput = z.strictObject({
  group_by: z
    .enum(GROUP_BYS)
    .describe("What to total by: month (revenue over time), product (what sells) or customer (who buys)."),
  from: z.iso.date().max(10).optional().describe("Only count orders on or after this date (YYYY-MM-DD)."),
  to: z.iso.date().max(10).optional().describe("Only count orders on or before this date (YYYY-MM-DD)."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_LIMIT)
    .default(DEFAULT_LIMIT)
    .describe(
      `How many groups to show (1 to ${MAX_LIMIT}, default ${DEFAULT_LIMIT}): the most recent months, or the ` +
        "products or customers with the most revenue. The rest are added up into one 'rest' figure.",
    ),
});

const Group = z.object({
  group: z.string().describe("The month (YYYY-MM), product or customer."),
  detail: z.string().nullable().describe("The product's category or the customer's city; null for months."),
  orders: z.number().int(),
  units: z.number().int(),
  revenue: z.number().describe("Pakistani rupees."),
  share_percent: z.number().describe("This group's share of total revenue, in percent."),
});

const SummaryOutput = z.object({
  group_by: z.enum(GROUP_BYS),
  from: z.string().nullable(),
  to: z.string().nullable(),
  groups: z.array(Group),
  rest: z
    .object({ groups: z.number().int(), units: z.number().int(), revenue: z.number(), share_percent: z.number() })
    .nullable()
    .describe("The groups not shown, added up; null when every group is shown."),
  total: z
    .object({ groups: z.number().int(), orders: z.number().int(), units: z.number().int(), revenue: z.number() })
    .describe("Everything in the date range. groups + rest always add up to this."),
});

// Step 9: the result shows as the SalesChart widget (widgets/sales-chart/) in
// hosts that support MCP Apps, through the standard _meta.ui.resourceUri link.
// Hosts without MCP Apps show the text, which still carries every figure.
//
// Payload: at most MAX_LIMIT (50) groups plus the rest and the total, a few
// KB, far under the roughly 130 KB a host keeps of one tool result.
export function registerGetSalesSummary(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Sales summary",
      description:
        "Adds up the user's company's sales by month, product or customer and shows them as a chart: revenue, " +
        "orders, units and each group's share of revenue, plus the grand total, with the groups not shown " +
        "added up so the figures always add up. Use it whenever the user wants totals, a trend, a ranking or " +
        "a comparison, or asks for a chart or graph: 'how have sales gone this year?' or 'chart our revenue " +
        "by month' (group_by month), 'what are our top 5 products?' (product), 'who are our biggest " +
        "customers?' (customer). Prefer it to answer_business_question for revenue by month, product or " +
        "customer, because it shows a chart. When the answer needs several figures or views at once, such as " +
        "'how did we do last quarter?', or a forecast, use show_dashboard. To see the orders behind a figure use list_orders. In apps that " +
        "support it, the chart has buttons to switch between month, product and customer; otherwise the " +
        "totals come back as text. Money is in Pakistani rupees (PKR).",
      inputSchema: SummaryInput,
      outputSchema: SummaryOutput,
      annotations: {
        title: "Sales summary",
        readOnlyHint: true, // fixed SELECTs in a read-only transaction
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: widgetUri("sales-chart") } },
    },
    async ({ group_by, from, to, limit }) => {
      if (from && to && from > to) {
        return toolError(`'from' (${from}) is after 'to' (${to}). Swap them, or leave one out.`);
      }
      let summary: Awaited<ReturnType<typeof salesSummary>>;
      try {
        // The company comes from the tenant context (the verified token), never from the request.
        summary = await forTenant(tenant, (db) => salesSummary(db, tenant.orgId, group_by, from ?? null, to ?? null, limit));
      } catch (error) {
        return databaseFailed("get_sales_summary", error, "Nothing was changed. Try the same call again in a moment.");
      }

      const { groups, rest, total } = summary;
      const range = from || to ? ` (orders ${from ? `from ${from}` : ""}${from && to ? " " : ""}${to ? `to ${to}` : ""})` : "";
      const text =
        total.orders === 0
          ? `Sales by ${group_by}${range}: no orders found for this company. If the user expected data, try a wider date range.`
          : [
              `Sales by ${group_by}${range}: ${total.orders} orders, ${total.units} units, ${total.revenue} PKR in all.`,
              "",
              markdownTable(groups),
              rest ? `\nThe other ${rest.groups} ${group_by}(s): ${rest.units} units, ${rest.revenue} PKR (${rest.share_percent}%).` : "",
            ].join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: { group_by, from: from ?? null, to: to ?? null, groups, rest, total },
      };
    },
  );
}
