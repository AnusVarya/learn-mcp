import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import type { TenantContext } from "../tenant/context";
import { forTenant } from "../db/client";
import { QUESTION_NAMES, QUESTIONS } from "../sales/questions";
import { markdownTable, Row } from "../sales/results";
import { databaseFailed, toolError } from "./errors";

const DEFAULT_LIMIT = 12;
const MAX_LIMIT = 50;

const questionList = QUESTION_NAMES.map((name) => `${name} (${QUESTIONS[name].description})`).join("; ");

const AnswerInput = z.strictObject({
  question: z
    .enum(QUESTION_NAMES)
    .describe("Which business question to answer. Pick the one closest to what the user asked."),
  from: z.iso
    .date()
    .max(10)
    .optional()
    .describe("Only count orders on or after this date (YYYY-MM-DD). Leave out for all orders."),
  to: z.iso
    .date()
    .max(10)
    .optional()
    .describe("Only count orders on or before this date (YYYY-MM-DD). Leave out for all orders."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_LIMIT)
    .default(DEFAULT_LIMIT)
    .describe(`The most rows to return (1 to ${MAX_LIMIT}, default ${DEFAULT_LIMIT}), such as 5 for a top 5.`),
});

const AnswerOutput = z.object({
  question: z.enum(QUESTION_NAMES),
  title: z.string(),
  from: z.string().nullable().describe("The first order date counted, or null for no limit."),
  to: z.string().nullable().describe("The last order date counted, or null for no limit."),
  rows: z.array(Row).describe("The answer, one object per row. Money is in Pakistani rupees."),
});

export function registerAnswerBusinessQuestion(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a business question",
      description:
        "Answers one of ten fixed business questions about the user's company's sales, from the " +
        "normalized sales tables. The questions are: " +
        questionList +
        ". Use it when the user asks about revenue, products, customers, cities, categories, order " +
        "values or prices, and pick the closest question; combine several calls for a broader " +
        "question. It can't run any other query: if none of the ten fits, say so instead of " +
        "guessing. For revenue by month, by product or by customer use get_sales_summary instead: it shows a " +
        "chart and its totals add up. Money is in Pakistani rupees (PKR).",
      inputSchema: AnswerInput,
      outputSchema: AnswerOutput,
      annotations: {
        title: "Answer a business question",
        readOnlyHint: true, // a fixed SELECT in a read-only transaction
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, from, to, limit }) => {
      if (from && to && from > to) {
        return toolError(`'from' (${from}) is after 'to' (${to}). Swap them, or leave one out.`);
      }
      const { title, sql } = QUESTIONS[question];
      let rows: Row[];
      try {
        // The company comes from the tenant context (the verified token), never from the request.
        rows = await forTenant(tenant, async (db) => (await db.query<Row>(sql, [tenant.orgId, from ?? null, to ?? null, limit])).rows);
      } catch (error) {
        return databaseFailed(
          "answer_business_question",
          error,
          "Nothing was changed. Try the same question again in a moment.",
        );
      }
      const range = from || to ? ` (orders ${from ? `from ${from}` : ""}${from && to ? " " : ""}${to ? `to ${to}` : ""})` : "";
      const text =
        rows.length === 0
          ? `${title}${range}: no orders found for this company. If the user expected data, their company may not have any sales yet.`
          : `${title}${range}:\n\n${markdownTable(rows)}`;
      return {
        content: [{ type: "text", text }],
        structuredContent: { question, title, from: from ?? null, to: to ?? null, rows },
      };
    },
  );
}
