import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { createSupplier, NewSupplier, Supplier } from "../inventory/suppliers";
import type { TenantContext } from "../tenant/context";
import { inventoryResult, inventoryTool } from "./inventory-tool";

export function registerCreateSupplier(server: McpServer, tenant: TenantContext): void {
  inventoryTool(server, tenant, {
    name: "create_supplier",
    title: "Create a supplier",
    description: "Adds a supplier. Managers only. Then add its prices with set_supplier_price.",
    input: NewSupplier,
    output: Supplier,
    access: "manager",
    forbidden: "add suppliers",
    idempotent: true,
    run: async (args) => inventoryResult("Supplier created.", await createSupplier(tenant, args)),
  });
}
