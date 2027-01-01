import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { requireConfirmation } from "../confirm/confirm";
import { PoNumber } from "../inventory/common";
import { getPurchaseOrder, moveOrder, PurchaseOrder, wrongStatus } from "../inventory/purchase-orders";
import { orderChanged } from "../inventory/order-runs";
import type { TenantContext } from "../tenant/context";
import { inventoryResult, inventoryTool } from "./inventory-tool";
import { toolError } from "./errors";

export function registerMarkPurchaseOrderSent(server: McpServer, tenant: TenantContext): void {
  inventoryTool(server, tenant, {
    name: "mark_purchase_order_sent",
    title: "Mark a purchase order sent",
    description: "Records that an approved order was sent to the supplier. Managers only. This server sends nothing itself.",
    input: z.strictObject({ po_number: PoNumber }),
    output: PurchaseOrder,
    access: "manager",
    forbidden: "mark as sent purchase orders",
    destructive: true,
    idempotent: true,
    run: async (args, ctx, raw) => {
      const order = await getPurchaseOrder(tenant, args.po_number);
      const refused = wrongStatus(order.po_number, order.status, "send");
      if (refused) return toolError(refused);
      const confirm = await requireConfirmation(ctx, tenant, {
        tool: "mark_purchase_order_sent",
        args: raw,
        summary: `This marks as sent purchase order ${order.po_number} to ${JSON.stringify(order.supplier)}, total ${order.total} ${order.currency ?? ""}.`,
        typeToConfirm: `SEND ${order.po_number}`,
      });
      if (confirm) return confirm;
      const moved = await moveOrder(tenant, args.po_number, "send");
      await orderChanged(tenant, moved.po_number);
      return inventoryResult(`Purchase order ${moved.po_number} is now ${moved.status}.`, moved);
    },
  });
}
