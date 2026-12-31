import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { requireConfirmation } from "../confirm/confirm";
import { getProduct } from "../inventory/products";
import { SavedPrice, setSupplierPrice, SupplierPrice } from "../inventory/suppliers";
import type { TenantContext } from "../tenant/context";
import { inventoryResult, inventoryTool } from "./inventory-tool";

export function registerSetSupplierPrice(server: McpServer, tenant: TenantContext): void {
  inventoryTool(server, tenant, {
    name: "set_supplier_price",
    title: "Set a supplier's price",
    description:
      "Sets what a supplier charges for a product, and optionally makes them its preferred supplier. Managers " +
      "only. Orders already made keep their old price.",
    input: SupplierPrice,
    output: SavedPrice,
    access: "manager",
    forbidden: "change supplier prices",
    destructive: true,
    idempotent: true,
    run: async (args, ctx, raw) => {
      await getProduct(tenant, args.sku); // Don't ask about a product that isn't there.
      const confirm = await requireConfirmation(ctx, tenant, {
        tool: "set_supplier_price",
        args: raw,
        summary:
          `This sets ${JSON.stringify(args.supplier)}'s price for ${args.sku} to ${args.unit_cost}` +
          `${args.preferred ? " and makes them its preferred supplier" : ""}.`,
        typeToConfirm: args.sku,
      });
      if (confirm) return confirm;
      return inventoryResult("Price saved.", await setSupplierPrice(tenant, args));
    },
  });
}
