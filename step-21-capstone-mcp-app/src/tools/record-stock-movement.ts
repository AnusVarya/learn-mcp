import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { Quantity, RequestKey, Sku } from "../inventory/common";
import { recordMovement, StockChange } from "../inventory/stock";
import type { TenantContext } from "../tenant/context";
import { inventoryResult, inventoryTool } from "./inventory-tool";

export function registerRecordStockMovement(server: McpServer, tenant: TenantContext): void {
  inventoryTool(server, tenant, {
    name: "record_stock_movement",
    title: "Record stock in or out",
    description:
      "Records stock coming in (receipt) or going out (issue), such as a sale, damage or a return. " +
      "For a delivery against a purchase order use receive_purchase_order instead, and to set stock to what " +
      "was counted use record_stock_count.",
    input: z.strictObject({
      sku: Sku,
      kind: z.enum(["receipt", "issue"]).describe("receipt adds to stock, issue takes from it."),
      quantity: Quantity.describe("How many units, always positive."),
      reason: z.string().trim().min(1).max(300).describe("Why, in a few words."),
      request_key: RequestKey,
    }),
    output: StockChange,
    access: "staff",
    idempotent: true,
    run: async (args) => {
      const done = await recordMovement(tenant, args);
      const what = done.already_recorded ? "Already recorded; nothing changed." : "Recorded.";
      return inventoryResult(`${what} ${done.sku}: ${done.on_hand} on hand.`, done);
    },
  });
}
