import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { listSuppliers, Supplier } from "../inventory/suppliers";
import type { TenantContext } from "../tenant/context";
import { inventoryResult, inventoryTool, Limit } from "./inventory-tool";

export function registerListSuppliers(server: McpServer, tenant: TenantContext): void {
  inventoryTool(server, tenant, {
    name: "list_suppliers",
    title: "List suppliers",
    description: "This company's suppliers with contact details, lead time, payment terms and notes.",
    input: z.strictObject({
      query: z.string().trim().min(1).max(120).optional().describe("Part of a name."),
      limit: Limit,
      cursor: z.string().max(120).optional().describe("next_cursor from the previous page."),
    }),
    output: z.object({ suppliers: z.array(Supplier), next_cursor: z.string().nullable() }),
    access: "read",
    idempotent: true,
    run: async (args) => {
      const page = await listSuppliers(tenant, args);
      return inventoryResult(`${page.suppliers.length} supplier(s)${page.next_cursor ? ", and more" : ""}.`, page);
    },
  });
}
