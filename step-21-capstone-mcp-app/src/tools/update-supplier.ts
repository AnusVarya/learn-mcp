import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { requireConfirmation } from "../confirm/confirm";
import { SupplierName } from "../inventory/common";
import { listSuppliers, NewSupplier, Supplier, updateSupplier } from "../inventory/suppliers";
import type { TenantContext } from "../tenant/context";
import { inventoryResult, inventoryTool } from "./inventory-tool";
import { toolError } from "./errors";

export function registerUpdateSupplier(server: McpServer, tenant: TenantContext): void {
  inventoryTool(server, tenant, {
    name: "update_supplier",
    title: "Update a supplier",
    description: "Changes a supplier's name, contact details, lead time, payment terms or notes. Managers only.",
    input: z.strictObject({
      supplier: SupplierName,
      new_name: NewSupplier.shape.name.optional(),
      ...NewSupplier.omit({ name: true }).partial().shape,
    }),
    output: Supplier,
    access: "manager",
    forbidden: "change suppliers",
    destructive: true,
    idempotent: true,
    run: async (args, ctx, raw) => {
      const { supplier, ...change } = args;
      const fields = Object.entries(change).filter(([, value]) => value !== undefined);
      if (fields.length === 0) return toolError("Nothing to change: pass at least one field.");
      const { suppliers } = await listSuppliers(tenant, { query: supplier, limit: 50 });
      if (!suppliers.some((s) => s.name.toLowerCase() === supplier.toLowerCase())) {
        return toolError("There's no supplier with that name. Use list_suppliers to get the exact name.");
      }
      const confirm = await requireConfirmation(ctx, tenant, {
        tool: "update_supplier",
        args: raw,
        summary: `This changes supplier ${JSON.stringify(supplier)}: ${fields.map(([k, v]) => `${k} becomes ${JSON.stringify(v)}`).join(", ")}.`,
        typeToConfirm: supplier,
      });
      if (confirm) return confirm;
      return inventoryResult("Supplier saved.", await updateSupplier(tenant, supplier, change));
    },
  });
}
