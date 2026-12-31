import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { Quantity, Sku } from "../inventory/common";
import { ReorderOptions, reorderOptions } from "../inventory/screens";
import type { TenantContext } from "../tenant/context";
import { inventoryTool } from "./inventory-tool";

// Opens the reorder form (widgets/reorder-form/). This tool only reads. The
// order is made later, when the person presses the form's button and the
// widget calls create_purchase_order through the host.

export function registerOpenReorderForm(server: McpServer, tenant: TenantContext): void {
  inventoryTool(server, tenant, {
    name: "open_reorder_form",
    title: "Open the reorder form",
    description:
      "Opens a form for a new purchase order, prefilled with what is low, which the user edits and submits " +
      "themselves. Use it when the user wants to order, reorder or restock ('reorder from Indus Foods', 'we " +
      "need more oil', 'raise a PO'). Pass the supplier and quantities they named, and nothing they didn't. " +
      "Prefer it to create_purchase_order. To only look at what is low, use get_stock_levels; to follow an " +
      "existing order, use get_purchase_order. Creates nothing. If the user can't see a form, agree the " +
      "details in the chat and use create_purchase_order.",
    input: z.strictObject({
      supplier: z.string().trim().min(1).max(120).optional().describe("The supplier the user named, as they said it."),
      lines: z
        .array(z.strictObject({ sku: Sku, quantity: Quantity }))
        .max(50)
        .optional()
        .describe("Products and quantities the user named."),
    }),
    output: ReorderOptions.extend({
      prefill: z.object({
        supplier: z.string().nullable(),
        lines: z.array(z.object({ sku: z.string(), quantity: z.number().int() })),
      }),
    }),
    access: "read",
    widget: "reorder-form",
    idempotent: true,
    run: async ({ supplier, lines }) => {
      const options = await reorderOptions(tenant, supplier);
      const found = options.suppliers.find((s) => s.name.toLowerCase() === supplier?.toLowerCase());
      const text =
        options.suppliers.length === 0
          ? "No supplier has a price for any product yet, so there's nothing to order. A manager can add prices with set_supplier_price."
          : `Opened the reorder form with ${options.suppliers.length} supplier(s).` +
            (supplier && !found ? " No supplier has exactly the name given, so the user picks one in the form." : "") +
            " The user submits it; don't call create_purchase_order for it unless they ask.";
      return {
        content: [{ type: "text", text }],
        structuredContent: { ...options, prefill: { supplier: found?.name ?? null, lines: lines ?? [] } },
      };
    },
  });
}
