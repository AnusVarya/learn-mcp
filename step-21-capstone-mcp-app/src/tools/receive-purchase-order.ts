import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { PoNumber, Quantity, RequestKey, Sku } from "../inventory/common";
import { PurchaseOrder, receiveOrder } from "../inventory/purchase-orders";
import { orderChanged } from "../inventory/order-runs";
import type { TenantContext } from "../tenant/context";
import { inventoryResult, inventoryTool } from "./inventory-tool";

export function registerReceivePurchaseOrder(server: McpServer, tenant: TenantContext): void {
  inventoryTool(server, tenant, {
    name: "receive_purchase_order",
    title: "Receive a delivery",
    description:
      "Books a delivery against an approved or sent purchase order and adds it to stock. Leave out lines only " +
      "when the user says everything outstanding arrived.",
    input: z.strictObject({
      po_number: PoNumber,
      lines: z.array(z.strictObject({ sku: Sku, quantity: Quantity })).min(1).max(50).optional().describe("What arrived."),
      request_key: RequestKey,
    }),
    output: PurchaseOrder.extend({ already_recorded: z.boolean() }),
    access: "staff",
    idempotent: true,
    run: async (args) => {
      const order = await receiveOrder(tenant, args);
      await orderChanged(tenant, order.po_number);
      const what = order.already_recorded ? "Already recorded." : "Delivery booked.";
      return inventoryResult(`${what} Purchase order ${order.po_number} is ${order.status}.`, order);
    },
  });
}
