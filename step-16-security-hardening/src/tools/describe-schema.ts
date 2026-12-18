import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import type { TenantContext } from "../tenant/context";
import { forTenant } from "../db/client";
import { describeTables, summarizeTables, Table } from "../sales/schema";
import { databaseFailed } from "./errors";

const DescribeSchemaOutput = z.object({
  tables: z.array(Table).describe("The normalized sales tables, then the flat spreadsheet they replaced."),
});

export function registerDescribeSchema(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describes how the company's sales data is stored: each table with its columns and types, " +
        "primary key, foreign keys, UNIQUE and CHECK constraints, and how many rows belong to the " +
        "user's company. Covers the five normalized tables (categories, products, customers, orders, " +
        "order_items) and the original flat spreadsheet (staging.flat_sales). Use it when the user " +
        "asks how the data is organised, what a table or key means, why the design is normalized, or " +
        "to draw or explain the database diagram. It doesn't answer business questions: use " +
        "answer_business_question for those.",
      // No inputs: it always describes the same tables, for the user's own company.
      inputSchema: z.strictObject({}),
      outputSchema: DescribeSchemaOutput,
      annotations: {
        title: "Describe the sales database",
        readOnlyHint: true, // only reads the catalog and counts rows
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false, // reads only this server's own database
      },
    },
    async () => {
      try {
        const tables = await forTenant(tenant, (db) => describeTables(db, tenant.orgId));
        return {
          content: [{ type: "text", text: summarizeTables(tables) }],
          structuredContent: { tables },
        };
      } catch (error) {
        return databaseFailed("describe_schema", error, "Nothing was changed. Try describe_schema again in a moment.");
      }
    },
  );
}
