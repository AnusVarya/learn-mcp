import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { requireConfirmation } from "../confirm/confirm";
import { RequestKey, Sku } from "../inventory/common";
import { LARGE_ADJUSTMENT, previewCount, recordCount, StockChange } from "../inventory/stock";
import type { TenantContext } from "../tenant/context";
import { inventoryResult, inventoryTool } from "./inventory-tool";

export function registerRecordStockCount(server: McpServer, tenant: TenantContext): void {
  inventoryTool(server, tenant, {
    name: "record_stock_count",
    title: "Record a stock count",
    description:
      "Sets a product's stock to what was counted on the shelf, recording the difference. A difference of more " +
      `than ${LARGE_ADJUSTMENT} units needs the user's confirmation.`,
    input: z.strictObject({
      sku: Sku,
      counted: z.number().int().min(0).max(10_000_000).describe("How many are on the shelf."),
      note: z.string().trim().min(1).max(300).optional(),
      request_key: RequestKey,
    }),
    output: StockChange,
    access: "staff",
    mayConfirm: true,
    idempotent: true,
    run: async (args, ctx, raw) => {
      const preview = await previewCount(tenant, args.sku, args.counted, args.request_key);
      if (!preview.done && Math.abs(preview.difference) > LARGE_ADJUSTMENT) {
        const confirm = await requireConfirmation(ctx, tenant, {
          tool: "record_stock_count",
          args: raw,
          summary: `This changes the recorded stock of ${args.sku} from ${preview.on_hand} to ${args.counted}.`,
          typeToConfirm: args.sku,
        });
        if (confirm) return confirm;
      }
      const done = await recordCount(tenant, args);
      const what = done.already_recorded ? "Already recorded; nothing changed." : `Count saved (change ${done.change}).`;
      return inventoryResult(`${what} ${done.sku}: ${done.on_hand} on hand.`, done);
    },
  });
}
