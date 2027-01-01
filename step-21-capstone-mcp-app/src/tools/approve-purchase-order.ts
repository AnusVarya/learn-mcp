import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { requireConfirmation } from "../confirm/confirm";
import { PoNumber } from "../inventory/common";
import { getPurchaseOrder, moveOrder, PurchaseOrder, wrongStatus } from "../inventory/purchase-orders";
import { orderChanged } from "../inventory/order-runs";
import type { TenantContext } from "../tenant/context";
import { inventoryResult, inventoryTool } from "./inventory-tool";
import { toolError } from "./errors";

export function registerApprovePurchaseOrder(server: McpServer, tenant: TenantContext): void {
  inventoryTool(server, tenant, {
    name: "approve_purchase_order",
    title: "Approve a purchase order",
    description: "Approves a draft purchase order. Managers only. A manager may approve their own order, and that is recorded.",
    input: z.strictObject({ po_number: PoNumber }),
    output: PurchaseOrder,
    access: "manager",
    forbidden: "approve purchase orders",
    destructive: true,
    idempotent: true,
    run: async (args, ctx, raw) => {
      const order = await getPurchaseOrder(tenant, args.po_number);
      const refused = wrongStatus(order.po_number, order.status, "approve");
      if (refused) return toolError(refused);
      const confirm = await requireConfirmation(ctx, tenant, {
        tool: "approve_purchase_order",
        args: raw,
        summary: `This approves purchase order ${order.po_number} to ${JSON.stringify(order.supplier)}, total ${order.total} ${order.currency ?? ""}.`,
        typeToConfirm: `APPROVE ${order.po_number}`,
      });
      if (confirm) return confirm;
      const moved = await moveOrder(tenant, args.po_number, "approve");
      await orderChanged(tenant, moved.po_number);
      return inventoryResult(`Purchase order ${moved.po_number} is now ${moved.status}.`, moved);
    },
  });
}
