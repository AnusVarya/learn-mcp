import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { createProduct, NewProduct, ProductDetail } from "../inventory/products";
import type { TenantContext } from "../tenant/context";
import { inventoryResult, inventoryTool } from "./inventory-tool";

export function registerCreateProduct(server: McpServer, tenant: TenantContext): void {
  inventoryTool(server, tenant, {
    name: "create_product",
    title: "Create a product",
    description: "Adds a new product to the catalog. Managers only. Stock starts at 0; use record_stock_count to set it.",
    input: NewProduct,
    output: ProductDetail,
    access: "manager",
    forbidden: "add products",
    idempotent: true,
    run: async (args) => {
      const product = await createProduct(tenant, args);
      return inventoryResult(`Created ${product.sku}.`, product);
    },
  });
}
