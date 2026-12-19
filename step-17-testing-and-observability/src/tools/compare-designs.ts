import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import type { TenantContext } from "../tenant/context";
import { forTenant } from "../db/client";
import { COMPARISON_NAMES, COMPARISONS, describeDifferences, findFlatAnomalies } from "../sales/comparisons";
import { markdownTable, Row } from "../sales/results";
import { databaseFailed, toolError } from "./errors";

const comparisonList = COMPARISON_NAMES.map((name) => `${name} (${COMPARISONS[name].description})`).join("; ");

const CompareInput = z.strictObject({
  question: z.enum(COMPARISON_NAMES).describe("Which question to ask of both designs."),
});

const CompareOutput = z.object({
  question: z.enum(COMPARISON_NAMES),
  title: z.string(),
  flat: z.array(Row).describe("The answer from the flat spreadsheet (staging.flat_sales)."),
  normalized: z.array(Row).describe("The answer from the normalized tables."),
  differences: z.array(z.string()).describe("Where the two answers disagree, row by row."),
  anomalies: z.array(z.string()).describe("Problems found in this company's flat spreadsheet, and how normalizing fixes each."),
});

export function registerCompareDesigns(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat and normalized designs",
      description:
        "Asks one question of the company's original flat sales spreadsheet and of the normalized " +
        "tables that replaced it, and reports both answers, where they differ, and the update, " +
        "insert and delete anomalies in the spreadsheet that explain the differences. The questions " +
        `are: ${comparisonList}. Use it when the user asks why the data was normalized, why the old ` +
        "spreadsheet gave different numbers, or why a customer had two cities. For ordinary business " +
        "questions use answer_business_question instead, which uses the normalized tables only.",
      inputSchema: CompareInput,
      outputSchema: CompareOutput,
      annotations: {
        title: "Compare the flat and normalized designs",
        readOnlyHint: true, // fixed SELECTs in a read-only transaction
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question }) => {
      const comparison = COMPARISONS[question];
      let result: { flat: Row[]; normalized: Row[]; anomalies: string[] | null };
      try {
        result = await forTenant(tenant, async (db) => {
          // The company comes from the tenant context (the verified token), never from the request.
          const anomalies = await findFlatAnomalies(db, tenant.orgId);
          if (!anomalies) return { flat: [], normalized: [], anomalies };
          const flat = (await db.query<Row>(comparison.flatSql, [tenant.orgId])).rows;
          const normalized = (await db.query<Row>(comparison.normalizedSql, [tenant.orgId])).rows;
          return { flat, normalized, anomalies };
        });
      } catch (error) {
        return databaseFailed("compare_designs", error, "Nothing was changed. Try the same comparison again in a moment.");
      }
      if (!result.anomalies) {
        return toolError(
          "This company has no flat spreadsheet data (staging.flat_sales), so there is nothing to compare. " +
            "The sample spreadsheet belongs to the demo company; the developer can copy it into this company " +
            "with `npm run db:seed`. Don't retry until that's done.",
        );
      }
      const differences = describeDifferences(comparison, result.flat, result.normalized);
      const text = [
        `${comparison.title}: flat spreadsheet vs normalized tables.`,
        `Flat spreadsheet:\n${markdownTable(result.flat)}`,
        `Normalized tables:\n${markdownTable(result.normalized)}`,
        differences.length > 0 ? `Differences:\n${differences.map((d) => `- ${d}`).join("\n")}` : "Differences: none for this question.",
        `Anomalies in the spreadsheet:\n${result.anomalies.map((a) => `- ${a}`).join("\n")}`,
      ].join("\n\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: {
          question,
          title: comparison.title,
          flat: result.flat,
          normalized: result.normalized,
          differences,
          anomalies: result.anomalies,
        },
      };
    },
  );
}
