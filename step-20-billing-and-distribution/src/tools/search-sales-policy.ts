import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { forTenant } from "../db/client";
import { logSafely } from "../db/safe-error";
import { embedder, embedOne } from "../search/embed";
import { POLICY_RESULTS, type PolicyMatch, searchPolicies, storedModels, thresholdFor } from "../search/search";
import type { TenantContext } from "../tenant/context";
import { databaseFailed, toolError } from "./errors";
import { checkSearchLimit } from "./rate-limit";
import { untrusted } from "../shared/untrusted";

// search_sales_policy (book lessons 19.13 to 19.15): finds the rules in the
// signed-in company's own sales policies that are closest in meaning to the
// question, and returns each with its document and line so a person can
// check it. Below the threshold it abstains instead of offering the nearest
// wrong rule. The company comes only from the tenant context (the verified
// token); nothing in the input can name another one.

const Passage = z.object({
  document_id: z.string().describe("The policy document's short name, such as 'discounts'."),
  document_title: z.string().describe("The document's title, for the citation."),
  source: z.string().describe("Where the document came from, such as a file path."),
  line: z.number().int().describe("The line of the document the rule is on, for the citation."),
  text: z.string().describe("The rule, exactly as written."),
  similarity: z.number().describe("How close in meaning to the question: 1 is the same meaning, 0 unrelated."),
});

const SearchSalesPolicyInput = z.strictObject({
  question: z
    .string()
    .trim()
    .min(3)
    .max(500)
    .describe("The user's question about the company's sales policies, in their own words."),
});

const SearchSalesPolicyOutput = z.object({
  question: z.string(),
  abstained: z.boolean().describe("True when no rule is close enough: the policies don't answer this."),
  passages: z.array(Passage).max(POLICY_RESULTS).describe("The closest rules, nearest first. Empty when abstained."),
  threshold: z.number().describe("The lowest similarity accepted."),
  best_similarity: z.number().nullable().describe("The nearest rule's similarity, even when below the threshold."),
  message: z.string().describe("What to do with this result."),
});
type Output = z.infer<typeof SearchSalesPolicyOutput>;

const ABSTAIN_MESSAGE =
  "No policy passage is close enough to this question. Tell the user the company's sales policies don't " +
  "cover it, and suggest they ask their manager. Don't answer it from general knowledge or guess a rule.";

const CITE_MESSAGE =
  "Answer only from these rules, and cite each one you use by document title and line, for example " +
  "\"(Discounts, line 6)\". The search finds rules; it doesn't compare numbers, so check any amount, " +
  "percentage or number of days in the user's question against the cited rule yourself. If none of these " +
  "rules answers the question, say the policies don't cover it.";

const cite = (p: PolicyMatch) => `${p.document_title}, line ${p.line}`;

export function registerSearchSalesPolicy(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "search_sales_policy",
    {
      title: "Search sales policies",
      description:
        "Searches this company's own sales policies (discounts, returns, credit terms and any others it has " +
        "loaded) by meaning, so the user's own words find the right rule. Returns up to three rules, each with " +
        "its document title and line, or abstained: true when no rule is close enough. Use it for any question " +
        "about what the company allows, and never answer a policy question from memory. Cite every rule you use " +
        "by document title and line. If it abstains, say plainly that the policies don't cover the question. " +
        "Read-only.",
      inputSchema: SearchSalesPolicyInput,
      outputSchema: SearchSalesPolicyOutput,
      annotations: {
        title: "Search sales policies",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question }) => {
      // Step 16: each search costs a Workers AI call, so it has a per-person limit (src/tools/rate-limit.ts).
      const limited = await checkSearchLimit(tenant);
      if (limited) return limited;
      // 1. Embed the question, before opening a transaction: a model call
      //    shouldn't hold a database connection.
      const using = embedder();
      let vector: number[];
      try {
        vector = await embedOne(question, using);
      } catch (error) {
        logSafely("search_sales_policy couldn't embed the question", error);
        return toolError(
          "The policy search couldn't reach the embeddings model just now, so nothing was searched. " +
            "Try search_sales_policy again in a moment; don't answer the policy question from memory meanwhile.",
        );
      }

      // 2. Search the company's passages, in its read-only transaction.
      let found: { passages: PolicyMatch[]; models: string[] };
      try {
        found = await forTenant(tenant, async (db) => {
          const passages = await searchPolicies(db, tenant.orgId, vector, using.model);
          return { passages, models: passages.length > 0 ? [] : await storedModels(db, tenant.orgId, "policy_passages") };
        });
      } catch (error) {
        return databaseFailed("search_sales_policy", error, "Nothing was changed. Try search_sales_policy again in a moment.");
      }

      // 3. Nothing at all for this model: say why, rather than abstain.
      if (found.passages.length === 0) {
        if (found.models.length === 0) {
          return toolError(
            "This company has no sales policies loaded yet, so there is nothing to search. Tell the user, and " +
              "suggest an admin adds them (add_policy_document). Don't answer the policy question from memory.",
          );
        }
        return toolError(
          `This company's policies were embedded with a different model (${found.models.join(", ")}) from the one ` +
            `searching now (${using.model}), and embeddings from different models can't be compared. They must be ` +
            "embedded again (npm run embed) before they can be searched. Tell the user the policy search isn't " +
            "available yet; don't answer from memory.",
        );
      }

      // 4. Cite, or abstain below the threshold.
      const threshold = thresholdFor(using.model);
      const close = found.passages.filter((p) => p.similarity >= threshold);
      const best = found.passages[0]?.similarity ?? null;
      const result: Output = {
        question,
        abstained: close.length === 0,
        passages: close,
        threshold,
        best_similarity: best,
        message: close.length === 0 ? ABSTAIN_MESSAGE : CITE_MESSAGE,
      };
      const text =
        close.length === 0
          ? `Abstained: the nearest rule's similarity is ${best}, below the threshold of ${threshold}. ${ABSTAIN_MESSAGE}`
          : `${untrusted("company policies", close.map((p) => `(${cite(p)}, similarity ${p.similarity}) ${p.text}`).join("\n"))}\n\n${CITE_MESSAGE}`;
      return { content: [{ type: "text", text }], structuredContent: result };
    },
  );
}
