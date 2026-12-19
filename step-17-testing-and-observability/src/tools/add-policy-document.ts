import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { forTenant } from "../db/client";
import { logSafely } from "../db/safe-error";
import { replaceDocument } from "../search/documents";
import { embedder } from "../search/embed";
import {
  MAX_DOCUMENT_CHARACTERS,
  MAX_RULE_CHARACTERS,
  MAX_RULES_PER_DOCUMENT,
  type PolicyDocument,
  PolicyTextError,
  splitIntoPassages,
} from "../search/passages";
import { hasRole, type TenantContext } from "../tenant/context";
import { adminOnly, databaseFailed, toolError } from "./errors";
import { checkWriteLimit } from "./rate-limit";
import { CONFIRMATION_NOTE, ConfirmationArgs, requireConfirmation } from "../confirm/confirm";

// add_policy_document: an admin adds a sales policy, or replaces one, for
// their own company. The document is split into one passage per numbered
// rule, each rule is embedded through the AI binding, and the previous
// version's passages are replaced in one transaction: search sees the old
// version or the new one, never half of each. The company is the signed-in
// one; nothing in the input can name another.

/** Where documents added through this tool say they came from. */
export const TOOL_SOURCE = "add_policy_document";

const AddPolicyDocumentInput = z.strictObject({
  document_id: z
    .string()
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "lowercase words joined by hyphens, such as 'returns' or 'credit-terms'")
    .max(64)
    .describe(
      "A short name for the document, such as 'discounts' or 'credit-terms'. A document with the same name " +
        "is replaced.",
    ),
  text: z
    .string()
    // A hard cap on what the server accepts at all. The real limit is checked
    // below, so a document that's a little too long gets a clear message
    // saying how to fix it, rather than a schema error.
    .max(MAX_DOCUMENT_CHARACTERS * 2)
    .describe(
      `The whole document as plain text: a title line such as "# Returns", then each rule on its own line, ` +
        `numbered ("1. ...", "2. ..."). At most ${MAX_RULES_PER_DOCUMENT} rules and ` +
        `${MAX_DOCUMENT_CHARACTERS.toLocaleString("en")} characters.`,
    ),
});

const AddPolicyDocumentOutput = z.object({
  document_id: z.string(),
  title: z.string(),
  rules: z.number().int().describe("How many rules (passages) the document now has."),
  replaced: z.boolean().describe("True if a previous version of this document was replaced."),
  previous_rules: z.number().int().describe("How many rules the previous version had (0 if none)."),
  lines: z.array(z.number().int()).describe("The line each rule is on, for citations."),
});

export function registerAddPolicyDocument(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document",
      description:
        "Adds a sales policy document for this company, or replaces the one with the same document_id, so " +
        "search_sales_policy can find and cite its rules. The text must start with a title line (\"# Returns\") " +
        "and have each rule on its own numbered line. The previous version's rules are removed. Only admins of " +
        "the company may use it." + CONFIRMATION_NOTE,
      inputSchema: AddPolicyDocumentInput.extend(ConfirmationArgs),
      outputSchema: AddPolicyDocumentOutput,
      annotations: {
        title: "Add or replace a policy document",
        readOnlyHint: false,
        destructiveHint: true, // replaces (removes) the previous version's rules
        idempotentHint: true, // the same document twice leaves the same rules
        openWorldHint: false,
      },
    },
    async (args, ctx) => {
      const { document_id, text } = args;
      // Step 11: the per-user write limit, before anything else (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      // 1. Admins only, by the role read from the membership table on this request.
      if (!hasRole(tenant, "admin")) return adminOnly("add or replace policy documents");

      // 2. Split first: a document that can't be used is refused before any
      //    embedding is paid for or any row is touched.
      let document: PolicyDocument;
      try {
        document = splitIntoPassages(text);
      } catch (error) {
        if (error instanceof PolicyTextError) {
          return toolError(
            `${error.message} Nothing was changed. (Limits: ${MAX_RULES_PER_DOCUMENT} rules, ` +
              `${MAX_RULE_CHARACTERS.toLocaleString("en")} characters per rule, ` +
              `${MAX_DOCUMENT_CHARACTERS.toLocaleString("en")} characters per document.)`,
          );
        }
        throw error;
      }

      // Step 16: the person confirms by typing the document's name, before
      //    any embedding is paid for. A document with this name is replaced whole.
      const confirm = await requireConfirmation(ctx, tenant, {
        tool: "add_policy_document",
        args,
        summary: `This saves the policy document "${document_id}" (${document.title}), with ${document.passages.length} rules, for everyone in this company. If a document named "${document_id}" already exists, it is replaced whole and its old rules are deleted. Policy search uses the new rules at once.`,
        typeToConfirm: document_id,
      });
      if (confirm) return confirm;

      // 3. Embed every rule through the AI binding, outside the transaction.
      const using = embedder();
      let vectors: number[][];
      try {
        vectors = await using.embed(document.passages.map((p) => p.content));
      } catch (error) {
        logSafely("add_policy_document couldn't embed the rules", error);
        return toolError(
          "The rules couldn't be embedded just now, so nothing was changed. Try add_policy_document again in a moment.",
        );
      }

      // 4. Replace the document in one transaction, as the signed-in company.
      let replaced: Awaited<ReturnType<typeof replaceDocument>>;
      try {
        replaced = await forTenant(
          tenant,
          (db) =>
            replaceDocument(db, {
              orgId: tenant.orgId,
              documentId: document_id,
              title: document.title,
              source: TOOL_SOURCE,
              updatedBy: tenant.userId,
              passages: document.passages,
              vectors,
              model: using.model,
            }),
          { write: true },
        );
      } catch (error) {
        return databaseFailed(
          "add_policy_document",
          error,
          "Nothing was changed: the previous version, if any, is still in place. Try add_policy_document again in a moment.",
        );
      }

      const isReplacement = replaced.previousSource !== null;
      const result = {
        document_id,
        title: document.title,
        rules: document.passages.length,
        replaced: isReplacement,
        previous_rules: replaced.previousPassages,
        lines: document.passages.map((p) => p.line),
      };
      const note =
        replaced.previousSource?.startsWith("policies/") === true
          ? ` The previous version came from ${replaced.previousSource}; running npm run embed for this company ` +
            "would load that file again over this one."
          : "";
      return {
        content: [
          {
            type: "text",
            text:
              `${isReplacement ? "Replaced" : "Added"} "${document.title}" (${document_id}): ${result.rules} rules, ` +
              `on lines ${result.lines.join(", ")}.` +
              (isReplacement ? ` The previous version's ${replaced.previousPassages} rules were removed.` : "") +
              note,
          },
        ],
        structuredContent: result,
      };
    },
  );
}
