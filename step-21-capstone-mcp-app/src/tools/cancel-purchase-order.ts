import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { requireConfirmation } from "../confirm/confirm";
import { PoNumber } from "../inventory/common";
import { getPurchaseOrder, moveOrder, PurchaseOrder, wrongStatus } from "../inventory/purchase-orders";
import { orderChanged } from "../inventory/order-runs";
import type { TenantContext } from "../tenant/context";
import { inventoryResult, inventoryTool } from "./inventory-tool";
import { toolError } from "./errors";

export function registerCancelPurchaseOrder(server: McpServer, tenant: TenantContext): void {
  inventoryTool(server, tenant, {
    name: "cancel_purchase_order",
    title: "Cancel a purchase order",
    description: "Cancels a purchase order that has had no delivery. Managers only.",
    input: z.strictObject({ po_number: PoNumber, reason: z.string().trim().min(1).max(300).describe("Why it is cancelled.") }),
    output: PurchaseOrder,
    access: "manager",
    forbidden: "cancel purchase orders",
    destructive: true,
    idempotent: true,
    run: async (args, ctx, raw) => {
      const order = await getPurchaseOrder(tenant, args.po_number);
      const refused = wrongStatus(order.po_number, order.status, "cancel");
      if (refused) return toolError(refused);
      const confirm = await requireConfirmation(ctx, tenant, {
        tool: "cancel_purchase_order",
        args: raw,
        summary: `This cancels purchase order ${order.po_number} to ${JSON.stringify(order.supplier)}, total ${order.total} ${order.currency ?? ""}.`,
        typeToConfirm: `CANCEL ${order.po_number}`,
      });
      if (confirm) return confirm;
      const moved = await moveOrder(tenant, args.po_number, "cancel", args.reason);
      await orderChanged(tenant, moved.po_number);
      return inventoryResult(`Purchase order ${moved.po_number} is now ${moved.status}.`, moved);
    },
  });
}
