import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { limitsOn, planUsage } from "../usage/plan-usage";
import { unitsFor } from "../usage/units";
import { forTenant } from "../db/client";
import { logSafely } from "../db/safe-error";
import { importMessages } from "../imports/messages";
import { IMPORT_COLUMNS, MAX_IMPORT_BYTES, MAX_IMPORT_ROWS, MAX_ROWS_PER_ORDER, planImport } from "../imports/plan";
import { sendImportMessages } from "../imports/queue";
import { markImportFailed, recordImport } from "../imports/store";
import { hasRole, type TenantContext } from "../tenant/context";
import { tenantEnvelope } from "../tenant/keys";
import { adminOnly, databaseFailed, toolError } from "./errors";
import { checkWriteLimit } from "./rate-limit";
import { CONFIRMATION_NOTE, ConfirmationArgs, requireConfirmation } from "../confirm/confirm";

// Step 12: many orders at once, as background work. The tool does only what
// is quick and certain: it checks the file's shape, records the import in
// Neon, and puts the rows on a Cloudflare Queue. Then it answers with the
// import's ID. The Worker's queue consumer creates the orders later, and
// get_import_status reports how far it got and which rows failed.
//
// Why not create the orders here: a thousand orders is far more work than a
// tool call should do (it would hold the user, the model and a database
// connection the whole time, and fail halfway with no record of how far it
// got). A queue retries each piece on its own and keeps going if one fails.

const header = IMPORT_COLUMNS.join(",");

const BulkImportOrdersInput = z.strictObject({
  csv: z
    .string()
    .min(1)
    // Characters, as a first cheap check; planImport checks the real limit, in bytes.
    .max(MAX_IMPORT_BYTES)
    .describe(
      `The orders as CSV text. The first line must be exactly: ${header}. One row per product in an order; rows with the ` +
        `same order_ref become one order, for one customer (exact name or email) on one date (YYYY-MM-DD, or empty for ` +
        `today). quantity is whole units. At most ${MAX_IMPORT_ROWS.toLocaleString("en-US")} rows, ` +
        `${MAX_IMPORT_BYTES.toLocaleString("en-US")} bytes and ${MAX_ROWS_PER_ORDER} rows per order. No company column: ` +
        "orders always go to the user's own company.",
    ),
});

const BulkImportOrdersOutput = z.object({
  import_id: z.string().describe("Pass this to get_import_status to see progress and any rows that failed."),
  status: z.literal("queued"),
  total_rows: z.number().int(),
  total_orders: z.number().int(),
  messages: z.number().int().describe("How many queue messages carry the rows (at most 50 rows each)."),
});

/** Step 20: what the import takes from the month's allowance, for the confirmation. */
async function usageLine(tenant: TenantContext, args: unknown): Promise<string> {
  if (!limitsOn()) return "";
  const { limit } = await planUsage(tenant);
  const units = unitsFor("bulk_import_orders", args);
  return ` It uses ${units} of your company's ${limit} monthly units (${Math.round((units / limit) * 100)}%).`;
}

export function registerBulkImportOrders(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Import orders from CSV",
      description:
        "Imports many orders at once from CSV text, for the user's company's existing customers and products, at " +
        "today's list prices. It checks the file, queues it and returns an import_id straight away; the orders are " +
        "created in the background, usually within a minute. Then call get_import_status with that import_id to see " +
        "progress and any rows that failed, and why. Rows that can't become an order (an unknown customer or product, " +
        "a bad date or quantity) fail with their whole order, and every other order is still created. Only company " +
        "admins may import. Every call imports the file again, so never call it twice for the same file. For one " +
        "order, use create_order or open_order_form instead. Money is in Pakistani rupees (PKR)." + CONFIRMATION_NOTE,
      inputSchema: BulkImportOrdersInput.extend(ConfirmationArgs),
      outputSchema: BulkImportOrdersOutput,
      annotations: {
        title: "Import orders from CSV",
        readOnlyHint: false, // it creates orders (in the background)
        destructiveHint: false, // it only adds; nothing existing is changed or removed
        idempotentHint: false, // the same file twice imports its orders twice
        openWorldHint: false, // only this company's own database
      },
    },
    async (args, ctx) => {
      const { csv } = args;
      // Step 11: the per-user write limit, before anything else (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      // One call can create hundreds of orders, so only admins may import. The
      // consumer checks this again before writing, because the role can change
      // while the import waits in the queue.
      if (!hasRole(tenant, "admin")) return adminOnly("import orders in bulk");

      const planned = planImport(csv);
      if (!planned.ok) return toolError(`${planned.error} Nothing was imported.`);
      const { plan } = planned;
      // Step 16: created orders can't be deleted, so the person confirms by typing IMPORT.
      const confirm = await requireConfirmation(ctx, tenant, {
        tool: "bulk_import_orders",
        args,
        summary: `This creates ${plan.totalOrders} orders from ${plan.totalRows} CSV rows in this company, in the background. Orders can't be deleted afterwards, and each one may notify event subscribers.${await usageLine(tenant, args)}`,
        typeToConfirm: "IMPORT",
      });
      if (confirm) return confirm;

      const importId = crypto.randomUUID();
      // The company and user come from the tenant context (the verified
      // token), never from the file or the arguments.
      const messages = importMessages(tenantEnvelope(tenant), importId, plan.batches);

      // Record it first, so the consumer always finds the import its messages
      // name, and so a failure below leaves a record of what happened.
      try {
        await forTenant(tenant, (db) => recordImport(db, tenant, importId, plan), { write: true });
      } catch (error) {
        return databaseFailed("bulk_import_orders", error, "Nothing was queued or imported. It's safe to try the same import again in a moment.");
      }

      try {
        await sendImportMessages(messages);
      } catch (error) {
        logSafely("bulk_import_orders couldn't queue the import", error);
        // The consumer skips the messages of a failed import, so if any were
        // sent before the error, they create nothing.
        const reason = "The import couldn't be queued, so no orders were created.";
        try {
          await forTenant(tenant, (db) => markImportFailed(db, tenant.orgId, importId, reason), { write: true });
        } catch (markError) {
          logSafely("bulk_import_orders couldn't mark the import failed", markError);
        }
        return toolError(`${reason} It's safe to call bulk_import_orders again with the same CSV in a moment.`);
      }

      const result = {
        import_id: importId,
        status: "queued" as const,
        total_rows: plan.totalRows,
        total_orders: plan.totalOrders,
        messages: messages.length,
      };
      const text =
        `Queued import ${importId}: ${plan.totalRows} rows in ${plan.totalOrders} orders. The orders are created in ` +
        `the background, usually within a minute. Call get_import_status with import_id ${importId} to see progress ` +
        "and which rows failed, if any. Don't call bulk_import_orders again for this file: that would import it twice.";
      return { content: [{ type: "text", text }], structuredContent: result };
    },
  );
}
