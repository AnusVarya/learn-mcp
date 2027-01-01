import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { Quantity, RequestKey, Sku, SupplierName } from "../inventory/common";
import { createPurchaseOrder, PurchaseOrder } from "../inventory/purchase-orders";
import { orderCreated } from "../inventory/order-runs";
import type { TenantContext } from "../tenant/context";
import { inventoryResult, inventoryTool } from "./inventory-tool";

export function registerCreatePurchaseOrder(server: McpServer, tenant: TenantContext): void {
  inventoryTool(server, tenant, {
    name: "create_purchase_order",
    title: "Create a purchase order",
    description:
      "Makes a draft purchase order directly, priced from the supplier's prices. When the user wants to order or " +
      "restock, prefer open_reorder_form so they check it first; use this when they have confirmed the supplier and " +
      "quantities in the chat or can't use a form. It waits for a manager's approval; nothing is sent to the supplier.",
    input: z.strictObject({
      supplier: SupplierName,
      lines: z.array(z.strictObject({ sku: Sku, quantity: Quantity })).min(1).max(50),
      expected_date: z.iso.date().max(10).optional().describe("YYYY-MM-DD. Default: today plus the supplier's lead time."),
      notes: z.string().trim().max(1000).optional(),
      request_key: RequestKey,
    }),
    output: PurchaseOrder.extend({ already_created: z.boolean() }),
    access: "staff",
    idempotent: true,
    run: async (args) => {
      const order = await createPurchaseOrder(tenant, args);
      // Also on a retry, in case the first try stopped before the run was made.
      await orderCreated(tenant, order.po_number);
      const what = order.already_created ? "Already created:" : "Created";
      return inventoryResult(`${what} purchase order ${order.po_number} (${order.status}).`, order);
    },
  });
}
