import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { Sku } from "../inventory/common";
import { getProduct, ProductDetail } from "../inventory/products";
import type { TenantContext } from "../tenant/context";
import { inventoryResult, inventoryTool } from "./inventory-tool";

export function registerGetProduct(server: McpServer, tenant: TenantContext): void {
  inventoryTool(server, tenant, {
    name: "get_product",
    title: "Get a product",
    description: "One product by SKU: its stock, reorder levels, and which suppliers sell it at what price.",
    input: z.strictObject({ sku: Sku }),
    output: ProductDetail,
    access: "read",
    idempotent: true,
    run: async ({ sku }) => {
      const product = await getProduct(tenant, sku);
      return inventoryResult(`${product.sku}: ${product.on_hand} on hand, ${product.on_order} on order.`, product);
    },
  });
}
