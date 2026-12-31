import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { requireConfirmation } from "../confirm/confirm";
import { Sku } from "../inventory/common";
import { getProduct, NewProduct, ProductDetail, updateProduct } from "../inventory/products";
import type { TenantContext } from "../tenant/context";
import { inventoryResult, inventoryTool } from "./inventory-tool";
import { toolError } from "./errors";

export function registerUpdateProduct(server: McpServer, tenant: TenantContext): void {
  inventoryTool(server, tenant, {
    name: "update_product",
    title: "Update a product",
    description:
      "Changes a product's name, category, unit or reorder levels, or archives it. Managers only. Pass only " +
      "what the user asked to change.",
    input: z.strictObject({ sku: Sku, ...NewProduct.omit({ sku: true }).partial().shape, archived: z.boolean().optional() }),
    output: ProductDetail,
    access: "manager",
    forbidden: "change products",
    destructive: true,
    idempotent: true,
    run: async (args, ctx, raw) => {
      const { sku, ...change } = args;
      const fields = Object.entries(change).filter(([, value]) => value !== undefined);
      if (fields.length === 0) return toolError("Nothing to change: pass at least one field.");
      await getProduct(tenant, sku); // Don't ask about a product that isn't there.
      const confirm = await requireConfirmation(ctx, tenant, {
        tool: "update_product",
        args: raw,
        summary: `This changes product ${sku}: ${fields.map(([k, v]) => `${k} becomes ${JSON.stringify(v)}`).join(", ")}.`,
        typeToConfirm: sku,
      });
      if (confirm) return confirm;
      return inventoryResult(`Saved ${sku}.`, await updateProduct(tenant, sku, change));
    },
  });
}
