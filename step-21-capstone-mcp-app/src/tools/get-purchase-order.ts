import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { PoNumber } from "../inventory/common";
import { getPurchaseOrder, PurchaseOrder } from "../inventory/purchase-orders";
import { hasRole, type TenantContext } from "../tenant/context";
import { inventoryResult, inventoryTool } from "./inventory-tool";

export function registerGetPurchaseOrder(server: McpServer, tenant: TenantContext): void {
  inventoryTool(server, tenant, {
    name: "get_purchase_order",
    title: "Get a purchase order",
    description:
      "A card for one purchase order by number: status, dates, lines and how much of each has arrived. Use it for " +
      "'where is PO 14?', 'show me order 3' or before acting on an order. If the user doesn't know the number, use " +
      "list_purchase_orders first; for all late or waiting orders at once, show_inventory_dashboard.",
    input: z.strictObject({ po_number: PoNumber }),
    output: PurchaseOrder.extend({ viewer_can_manage: z.boolean().describe("True when this user is a manager, who may approve it.") }),
    access: "read",
    widget: "purchase-order",
    idempotent: true,
    run: async ({ po_number }) => {
      const order = await getPurchaseOrder(tenant, po_number);
      return inventoryResult(`Purchase order ${order.po_number} is ${order.status}${order.overdue ? " and overdue" : ""}.`, {
        ...order,
        viewer_can_manage: hasRole(tenant, "admin"),
      });
    },
  });
}
