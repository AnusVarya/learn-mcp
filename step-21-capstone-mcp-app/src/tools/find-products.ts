import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { listProducts, Product } from "../inventory/products";
import type { TenantContext } from "../tenant/context";
import { inventoryResult, inventoryTool, Limit, SkuCursor } from "./inventory-tool";

export function registerFindProducts(server: McpServer, tenant: TenantContext): void {
  inventoryTool(server, tenant, {
    name: "find_products",
    title: "Find products",
    description:
      "Finds products by name, SKU or category, as a text list. Use it to look up a SKU. To show the user stock " +
      "quantities as a table, use get_stock_levels.",
    input: z.strictObject({
      query: z.string().trim().min(1).max(120).optional().describe("Part of a SKU or name."),
      category: z.string().trim().min(1).max(60).optional(),
      include_archived: z.boolean().default(false),
      limit: Limit,
      cursor: SkuCursor,
    }),
    output: z.object({ products: z.array(Product), next_cursor: z.string().nullable() }),
    access: "read",
    idempotent: true,
    run: async (args) => {
      const page = await listProducts(tenant, args);
      return inventoryResult(`${page.products.length} product(s)${page.next_cursor ? ", and more" : ""}.`, page);
    },
  });
}
