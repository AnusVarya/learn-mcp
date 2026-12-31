import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { SupplierName } from "../inventory/common";
import { listPurchaseOrders, PO_STATUSES, PurchaseOrderSummary } from "../inventory/purchase-orders";
import type { TenantContext } from "../tenant/context";
import { inventoryResult, inventoryTool, Limit } from "./inventory-tool";

export function registerListPurchaseOrders(server: McpServer, tenant: TenantContext): void {
  inventoryTool(server, tenant, {
    name: "list_purchase_orders",
    title: "List purchase orders",
    description:
      "Lists purchase orders, newest first, filtered by status, supplier or overdue. Use it to find an order's number. " +
      "For one order, get_purchase_order shows it; for what needs attention overall, show_inventory_dashboard.",
    input: z.strictObject({
      status: z.enum(PO_STATUSES).optional(),
      supplier: SupplierName.optional(),
      overdue_only: z.boolean().default(false),
      limit: Limit,
      cursor: z.number().int().min(1).max(1_000_000).optional().describe("next_cursor from the previous page."),
    }),
    output: z.object({
      orders: z.array(PurchaseOrderSummary),
      next_cursor: z.number().int().nullable(),
      currency: z.string().nullable(),
    }),
    access: "read",
    idempotent: true,
    run: async (args) => {
      const page = await listPurchaseOrders(tenant, args);
      return inventoryResult(`${page.orders.length} purchase order(s)${page.next_cursor ? ", and more" : ""}.`, page);
    },
  });
}
