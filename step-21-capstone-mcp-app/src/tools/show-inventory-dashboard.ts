import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { Dashboard, inventoryDashboard } from "../inventory/screens";
import type { TenantContext } from "../tenant/context";
import { inventoryResult, inventoryTool } from "./inventory-tool";

export function registerShowInventoryDashboard(server: McpServer, tenant: TenantContext): void {
  inventoryTool(server, tenant, {
    name: "show_inventory_dashboard",
    title: "Show the stockroom dashboard",
    description:
      "An overview of the whole stockroom on one screen: stock value, low items, orders waiting, open and late, " +
      "units in and out by week, and what needs attention. Use it for broad questions ('how's the stockroom " +
      "doing?', 'what needs my attention?', 'give me a summary', 'what's stuck?'). For a question about stock " +
      "quantities only, use get_stock_levels; about one order, get_purchase_order; to make an order, open_reorder_form.",
    input: z.strictObject({}),
    output: Dashboard,
    access: "read",
    widget: "inventory-dashboard",
    idempotent: true,
    run: async () => {
      const data = await inventoryDashboard(tenant);
      return inventoryResult(
        `${data.low_products} low product(s), ${data.awaiting_approval} order(s) awaiting approval, ` +
          `${data.open_orders} awaiting delivery (${data.overdue_orders} late).`,
        data,
      );
    },
  });
}
