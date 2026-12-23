import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { forTenant } from "../db/client";
import { logSafely } from "../db/safe-error";
import { embedder, embedOne } from "../search/embed";
import { type ProductMatch, searchProducts, storedModels, thresholdFor } from "../search/search";
import type { TenantContext } from "../tenant/context";
import { databaseFailed, toolError } from "./errors";
import { checkSearchLimit } from "./rate-limit";
import { untrusted } from "../shared/untrusted";

// find_products: finds the signed-in company's products by what they're for
// ("something for a shop with no fridge"), from the meaning of their
// descriptions, not their names. Same rules as search_sales_policy: the
// company from the tenant context only, a threshold, and no guess when
// nothing is close enough.

const MAX_PRODUCTS = 5;

const Product = z.object({
  name: z.string(),
  category: z.string(),
  list_price: z.number().describe("The current list price, in the company's currency."),
  description: z.string().describe("The product's description, which the match is based on."),
  similarity: z.number().describe("How close in meaning to the request: 1 is the same meaning, 0 unrelated."),
});

const FindProductsInput = z.strictObject({
  need: z
    .string()
    .trim()
    .min(3)
    .max(300)
    .describe("What the customer is looking for, in their own words, such as 'cooking oil for deep frying'."),
  limit: z.number().int().min(1).max(MAX_PRODUCTS).default(3).describe(`How many products to return, 1 to ${MAX_PRODUCTS}.`),
});

const FindProductsOutput = z.object({
  need: z.string(),
  abstained: z.boolean().describe("True when no product is close enough: the catalog has nothing for this."),
  products: z.array(Product).max(MAX_PRODUCTS).describe("The closest products, nearest first. Empty when abstained."),
  threshold: z.number(),
  best_similarity: z.number().nullable(),
  message: z.string().describe("What to do with this result."),
});
type Output = z.infer<typeof FindProductsOutput>;

const ABSTAIN_MESSAGE =
  "No product's description is close enough to this request. Tell the user the catalog doesn't seem to have " +
  "it; don't suggest a product that isn't listed here.";
const CITE_MESSAGE =
  "Recommend only from these products, by their exact names, and say why each fits using its description. " +
  "Prices are list prices before any discount.";

export function registerFindProducts(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "find_products",
    {
      title: "Find products",
      description:
        "Finds this company's products by what they are for, from the meaning of their descriptions, so a " +
        "customer's own words work (\"something for frying\", \"a drink that keeps without a fridge\"). Returns up " +
        "to five products, nearest first, each with its category, list price and description, or abstained: true " +
        "when nothing in the catalog is close enough. Recommend only products it returns, by their exact names, " +
        "and base each reason on the description it returned. Read-only.",
      inputSchema: FindProductsInput,
      outputSchema: FindProductsOutput,
      annotations: {
        title: "Find products",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ need, limit }) => {
      // Step 16: each search costs a Workers AI call, so it has a per-person limit (src/tools/rate-limit.ts).
      const limited = await checkSearchLimit(tenant);
      if (limited) return limited;
      const using = embedder();
      let vector: number[];
      try {
        vector = await embedOne(need, using);
      } catch (error) {
        logSafely("find_products couldn't embed the request", error);
        return toolError("The product search couldn't reach the embeddings model just now. Try find_products again in a moment.");
      }

      let found: { products: ProductMatch[]; models: string[] };
      try {
        found = await forTenant(tenant, async (db) => {
          const products = await searchProducts(db, tenant.orgId, vector, using.model, limit);
          return { products, models: products.length > 0 ? [] : await storedModels(db, tenant.orgId, "products") };
        });
      } catch (error) {
        return databaseFailed("find_products", error, "Nothing was changed. Try find_products again in a moment.");
      }

      if (found.products.length === 0) {
        return toolError(
          found.models.length === 0
            ? "This company's product descriptions haven't been embedded yet, so products can't be searched by " +
                "meaning. Tell the user; list_orders and get_sales_summary still work by product name."
            : `This company's product descriptions were embedded with a different model (${found.models.join(", ")}) ` +
                `from the one searching now (${using.model}), so they must be embedded again (npm run embed) first.`,
        );
      }

      const threshold = thresholdFor(using.model);
      const close = found.products.filter((p) => p.similarity >= threshold);
      const best = found.products[0]?.similarity ?? null;
      const result: Output = {
        need,
        abstained: close.length === 0,
        products: close,
        threshold,
        best_similarity: best,
        message: close.length === 0 ? ABSTAIN_MESSAGE : CITE_MESSAGE,
      };
      const text =
        close.length === 0
          ? `Abstained: the nearest product's similarity is ${best}, below the threshold of ${threshold}. ${ABSTAIN_MESSAGE}`
          : `${untrusted("product catalog", close.map((p) => `${p.name} (${p.category}, ${p.list_price}, similarity ${p.similarity}): ${p.description}`).join("\n"))}\n\n${CITE_MESSAGE}`;
      return { content: [{ type: "text", text }], structuredContent: result };
    },
  );
}
