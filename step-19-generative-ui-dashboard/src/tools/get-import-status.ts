import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { forTenant } from "../db/client";
import { MAX_IMPORT_ROWS } from "../imports/plan";
import { failedRows, findOwnImports, type ImportSummary } from "../imports/status";
import type { TenantContext } from "../tenant/context";
import { databaseFailed, toolError } from "./errors";
import { untrusted } from "../shared/untrusted";

// Step 12: how far a bulk import has got. bulk_import_orders answers straight
// away and the queue consumer works later, so this is how the model (and the
// user) find out what happened: rows created, rows failed and why, and
// whether it's finished.
//
// Only the caller's own imports, in the company this connection is for: the
// company and user come from the tenant context, never from the arguments.
// An import someone else started gets the same answer as one that doesn't
// exist, so the tool doesn't even confirm that it exists.
//
// Kept small for the model's context: at most FAILED_PAGE failed rows per
// call, with a count of the rest and how to ask for the next page.

const FAILED_PAGE = 20;
const RECENT = 5;

const GetImportStatusInput = z.strictObject({
  import_id: z
    .uuid()
    .max(36)
    .optional()
    .describe("The import_id bulk_import_orders returned. Leave out to get the user's most recent import, plus a short list of their other recent ones."),
  after_row: z
    .number()
    .int()
    .min(0)
    .max(MAX_IMPORT_ROWS)
    .default(0)
    .describe(`Show failed rows after this row number (for the next page of failures). 0, the default, starts at the beginning.`),
});

const ImportOverview = z.object({
  import_id: z.string(),
  status: z.enum(["queued", "running", "done", "refused", "failed"]),
  finished: z.boolean().describe("true once the import won't change any more: done, refused or failed."),
  started_at: z.string(),
  rows_total: z.number().int(),
  rows_created: z.number().int(),
  rows_failed: z.number().int(),
  rows_pending: z.number().int().describe("Rows with no result yet. Left over when an import is refused or failed: those rows were not imported."),
});

const GetImportStatusOutput = ImportOverview.extend({
  status_reason: z.string().nullable().describe("Why the import was refused or failed, if it was."),
  orders_total: z.number().int(),
  orders_created: z.number().int(),
  finished_at: z.string().nullable(),
  failed_rows: z.array(z.object({ row: z.number().int(), reason: z.string() })).describe(
    `Failed rows after after_row, in row order, at most ${FAILED_PAGE}. Row 1 is the first row after the CSV's header.`,
  ),
  more_failed_rows: z.number().int().describe("Failed rows beyond this page. Call again with after_row set to the last row shown to see them."),
  recent_imports: z
    .array(ImportOverview)
    .optional()
    .describe("Only when import_id was left out: the user's other recent imports, newest first."),
});

function overview(i: ImportSummary): z.infer<typeof ImportOverview> {
  return {
    import_id: i.import_id,
    status: i.status,
    finished: i.status === "done" || i.status === "refused" || i.status === "failed",
    started_at: i.created_at.toISOString(),
    rows_total: i.total_rows,
    rows_created: i.rows_created,
    rows_failed: i.rows_failed,
    rows_pending: i.total_rows - i.rows_created - i.rows_failed,
  };
}

export function registerGetImportStatus(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "get_import_status",
    {
      title: "Check a bulk import",
      description:
        "Shows how far one of the user's own bulk imports (from bulk_import_orders) has got: rows created, rows " +
        "failed with the reason for each, rows still waiting, and whether it's finished. Failed rows come " +
        `${FAILED_PAGE} at a time; use after_row for more. Leave out import_id for the user's latest import. If it ` +
        "isn't finished, wait a little and call again; don't start the import again. To fix failed rows, the user " +
        "corrects just those rows and imports them as a new file.",
      inputSchema: GetImportStatusInput,
      outputSchema: GetImportStatusOutput,
      annotations: {
        title: "Check a bulk import",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ import_id, after_row }) => {
      let found: ImportSummary[];
      let failures: Array<{ row: number; reason: string }> = [];
      let failedAfterPage = 0;
      try {
        ({ found, failures, failedAfterPage } = await forTenant(tenant, async (db) => {
          // Both from the tenant context: this company, this user.
          const found = await findOwnImports(db, tenant.orgId, tenant.userId, import_id ?? null, import_id ? 1 : RECENT + 1);
          const latest = found[0];
          if (!latest) return { found, failures: [], failedAfterPage: 0 };
          const { page, more } = await failedRows(db, tenant.orgId, latest.import_id, after_row, FAILED_PAGE);
          return { found, failures: page, failedAfterPage: more };
        }));
      } catch (error) {
        return databaseFailed("get_import_status", error, "Nothing was changed. Try again in a moment.");
      }

      const latest = found[0];
      if (!latest) {
        return toolError(
          import_id
            ? `No import ${import_id} was started by this user in this company. Check the import_id that bulk_import_orders returned, or leave it out to see the user's latest import.`
            : "This user hasn't started any bulk imports in this company yet.",
        );
      }

      const result: z.infer<typeof GetImportStatusOutput> = {
        ...overview(latest),
        status_reason: latest.status_reason,
        orders_total: latest.total_orders,
        orders_created: latest.orders_created,
        finished_at: latest.finished_at?.toISOString() ?? null,
        failed_rows: failures,
        more_failed_rows: failedAfterPage,
        ...(import_id ? {} : { recent_imports: found.slice(1).map(overview) }),
      };
      return { content: [{ type: "text", text: summary(result) }], structuredContent: result };
    },
  );
}

/** A few lines for the model to read; the structured result has the rest. */
function summary(r: z.infer<typeof GetImportStatusOutput>): string {
  const state = {
    queued: "is queued and hasn't started yet",
    running: "is still running",
    done: "is finished",
    refused: "was stopped",
    failed: "failed",
  }[r.status];
  const lines = [
    `Import ${r.import_id} ${state}: ${r.rows_created} of ${r.rows_total} rows created (${r.orders_created} of ${r.orders_total} orders), ` +
      `${r.rows_failed} failed, ${r.rows_pending} ${r.finished ? "not imported" : "still waiting"}.`,
  ];
  if (r.status_reason) lines.push(r.status_reason);
  if (!r.finished) lines.push("Call get_import_status again in a little while; don't start the import again.");
  if (r.failed_rows.length > 0) {
    // The reasons quote the CSV's own values, which whoever made the file chose.
    lines.push("Failed rows:", untrusted("imported CSV rows", r.failed_rows.map((f) => `- Row ${f.row}: ${f.reason}`).join("\n")));
  }
  if (r.more_failed_rows > 0) {
    lines.push(`${r.more_failed_rows} more failed rows; call again with after_row ${r.failed_rows.at(-1)?.row ?? 0} to see them.`);
  }
  if (r.recent_imports && r.recent_imports.length > 0) {
    lines.push(
      "Other recent imports:",
      ...r.recent_imports.map((i) => `- ${i.import_id} (${i.started_at}): ${i.status}, ${i.rows_created}/${i.rows_total} created, ${i.rows_failed} failed`),
    );
  }
  return lines.join("\n");
}
