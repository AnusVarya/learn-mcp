import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { listProducts, Product } from "../inventory/products";
import type { TenantContext } from "../tenant/context";
import { inventoryResult, inventoryTool, Limit, SkuCursor } from "./inventory-tool";

export function registerGetStockLevels(server: McpServer, tenant: TenantContext): void {
  inventoryTool(server, tenant, {
    name: "get_stock_levels",
    title: "Get stock levels",
    description:
      "A table of stock on hand and on order for this company's products. Use it for questions about quantities: " +
      "'what's running low?' or 'what should we reorder?' (set low_only), 'how much rice have we got?', 'show me " +
      "the stock'. A product is low when stock on hand is at or below its reorder point. For an overview that " +
      "includes orders and value, use show_inventory_dashboard; to actually order, open_reorder_form; for one " +
      "product's suppliers and prices, get_product.",
    input: z.strictObject({
      low_only: z.boolean().default(false),
      category: z.string().trim().min(1).max(60).optional(),
      limit: Limit,
      cursor: SkuCursor,
    }),
    output: z.object({ products: z.array(Product), next_cursor: z.string().nullable() }),
    access: "read",
    widget: "stock-table",
    idempotent: true,
    run: async (args) => {
      const page = await listProducts(tenant, args);
      const what = args.low_only ? "low product(s)" : "product(s)";
      return inventoryResult(`${page.products.length} ${what}${page.next_cursor ? ", and more" : ""}.`, page);
    },
  });
}
