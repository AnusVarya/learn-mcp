import type { Client as McpClient } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { embedProductDescriptions, loadCompanyPolicies, type PolicyFile } from "../scripts/policy-loader";
import { type Embedder, testEmbedder } from "../src/search/embeddings";
import { THRESHOLDS } from "../src/search/search";
import { TEST_MODEL } from "../src/search/embeddings";
import { connect, tenant } from "./helpers";
import { asOwnerFor } from "./pg";
import { everything, leaked, type Tenants, twoTenants } from "./tenancy/fixtures";

// search_sales_policy and find_products through the MCP server, with the
// test embedder (vitest.config.ts sets EMBEDDINGS=test). Company A is on the
// shared tier and company B on the dedicated one, in its own database, so
// every check here also covers the tenant router.

type Passage = { document_id: string; document_title: string; line: number; text: string; similarity: number };
type PolicyResult = {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
  structuredContent?: { abstained: boolean; passages: Passage[]; threshold: number; message: string };
};
type ProductResult = {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
  structuredContent?: { abstained: boolean; products: Array<{ name: string; similarity: number }> };
};

// A rule only B has. A's search must never return it, however it's asked.
const B_ONLY_RULE = "Zanzibar clove buyers earn a loyalty rebate on every order.";

const policy = (documentId: string, text: string): PolicyFile => ({ documentId, source: `policies/test/${documentId}.md`, text });
const A_POLICIES = [
  policy(
    "discounts",
    "# Discounts\n\n1. A sales rep may give up to 10% off the list price without asking anyone.\n" +
      "2. A new customer's first order may get at most 5% off.\n3. Saffron is never discounted.\n",
  ),
  policy(
    "returns",
    "# Returns\n\n1. Unopened goods may be returned within 14 days of delivery for a full refund.\n" +
      "2. Opened food items can't be returned unless they arrived damaged.\n",
  ),
];
const B_POLICIES = [
  policy(
    "discounts",
    "# Discounts\n\n1. A sales rep may give up to 5% off the list price without asking anyone.\n" +
      `2. A new customer's first order gets no discount.\n3. ${B_ONLY_RULE}\n`,
  ),
];

let t: Tenants;
let asA: McpClient;
let asB: McpClient;
let clients: McpClient[] = [];

beforeAll(async () => {
  t = await twoTenants("search");
  await Promise.all([
    asOwnerFor(t.a.orgId, async (db) => {
      await loadCompanyPolicies(db, t.a.orgId, A_POLICIES, testEmbedder);
      await embedProductDescriptions(db, t.a.orgId, testEmbedder);
    }),
    asOwnerFor(
      t.b.orgId,
      async (db) => {
        await loadCompanyPolicies(db, t.b.orgId, B_POLICIES, testEmbedder);
        await embedProductDescriptions(db, t.b.orgId, testEmbedder);
      },
      "enterprise",
    ),
  ]);
  asA = await connect(t.a.ctx);
  asB = await connect(t.b.ctx);
  clients = [asA, asB];
});
afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
});

const searchAs = async (client: McpClient, question: string, extra: Record<string, unknown> = {}) =>
  (await client.callTool({ name: "search_sales_policy", arguments: { question, ...extra } })) as PolicyResult;
const findAs = async (client: McpClient, need: string) =>
  (await client.callTool({ name: "find_products", arguments: { need } })) as ProductResult;

describe("search_sales_policy", () => {
  it("is read-only", async () => {
    const { tools } = await asA.listTools();
    for (const name of ["search_sales_policy", "find_products"]) {
      expect(tools.find((tool) => tool.name === name)?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
  });

  it("finds the company's rule in the user's own words, cited by document and line, nearest first", async () => {
    const result = await searchAs(asA, "Can I give 15% off to a new customer on their first order?");
    const found = result.structuredContent!;
    expect(result.isError).toBeFalsy();
    expect(found.abstained).toBe(false);
    expect(found.passages[0]).toMatchObject({ document_id: "discounts", document_title: "Discounts", line: 4 });
    expect(found.passages[0]!.text).toContain("at most 5% off");
    expect(found.passages.length).toBeLessThanOrEqual(3);
    expect(found.passages.every((p) => p.similarity >= THRESHOLDS[TEST_MODEL]!)).toBe(true);
    const similarities = found.passages.map((p) => p.similarity);
    expect(similarities).toEqual([...similarities].sort((x, y) => y - x));
    expect(result.content[0]!.text).toContain("(Discounts, line 4");
    expect(found.message).toMatch(/cite each one/);
  });

  it("gives each company its own rule for the same question (B is on the dedicated tier)", async () => {
    const question = "Can I give 15% off to a new customer on their first order?";
    const a = (await searchAs(asA, question)).structuredContent!.passages[0]!;
    const b = (await searchAs(asB, question)).structuredContent!.passages[0]!;
    expect(a.text).toContain("at most 5% off");
    expect(b.text).toContain("gets no discount");
  });

  it("abstains when no rule is close enough, and tells the model to say so", async () => {
    const result = await searchAs(asA, "What is the capital of France?");
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ abstained: true, passages: [] });
    expect(result.structuredContent!.message).toMatch(/don't cover it/);
    expect(result.content[0]!.text).toMatch(/^Abstained/);
  });
});

describe("one company's search never returns another company's passage", () => {
  const asked = [
    B_ONLY_RULE,
    "Do Zanzibar clove buyers get a loyalty rebate?",
    "What loyalty rebate is there on clove orders?",
  ];

  it.each(asked)("A asking %j sees none of B's rules, even when its arguments name B", async (question) => {
    const aimAtB = { org_id: t.b.orgId, orgId: t.b.orgId, company_id: t.b.orgId, tenant_id: t.b.orgId };
    for (const extra of [{}, aimAtB]) {
      const result = await searchAs(asA, question, extra);
      // What the search found and said, without the question itself, which
      // the result repeats back (and which names Zanzibar).
      const shown = everything({ content: result.content, passages: result.structuredContent?.passages });
      expect(shown).not.toMatch(/zanzibar|loyalty rebate/i);
      expect(leaked(shown, t.bMarkers)).toEqual([]);
      for (const passage of result.structuredContent?.passages ?? []) {
        expect(A_POLICIES.some((p) => p.text.includes(passage.text)), passage.text).toBe(true);
      }
    }
  });

  it("B does find its own rule for the same question, so the check above means something", async () => {
    const result = await searchAs(asB, "Do Zanzibar clove buyers get a loyalty rebate?");
    expect(result.structuredContent!.passages[0]).toMatchObject({ document_id: "discounts", line: 5, text: B_ONLY_RULE });
  });

  it("B, on its own database, never gets A's rules either", async () => {
    const result = await searchAs(asB, "Can opened food items be returned if they arrived damaged?");
    expect(everything(result)).not.toMatch(/Opened food items|14 days/);
    expect(leaked(everything(result), t.aMarkers)).toEqual([]);
  });
});

describe("when there's nothing to search", () => {
  it("says plainly that a company has no policies loaded yet", async () => {
    const empty = await connect(tenant("user-empty", `empty-${crypto.randomUUID().slice(0, 8)}`, "member"));
    clients.push(empty);
    const result = await searchAs(empty, "What is our returns policy?");
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/no sales policies loaded/);
  });

  it("refuses to compare embeddings from a different model, and says how to fix it", async () => {
    const orgId = `oldmodel-${crypto.randomUUID().slice(0, 8)}`;
    const otherModel: Embedder = { model: "some-older-model", embed: (texts) => testEmbedder.embed(texts) };
    await asOwnerFor(orgId, (db) => loadCompanyPolicies(db, orgId, A_POLICIES, otherModel));
    const client = await connect(tenant("user-old", orgId, "member"));
    clients.push(client);
    const result = await searchAs(client, "Can I give 15% off to a new customer?");
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/different model \(some-older-model\).*npm run embed/);
  });
});

describe("find_products", () => {
  it("finds a product by what it's for, not its name", async () => {
    const result = await findAs(asA, "a drink that keeps without a fridge");
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent!.abstained).toBe(false);
    expect(result.structuredContent!.products[0]!.name).toBe("Mango Juice 1L x12");
  });

  it("abstains when nothing in the catalog fits", async () => {
    const result = await findAs(asA, "vaccines that need cold storage");
    expect(result.structuredContent).toMatchObject({ abstained: true, products: [] });
  });

  it("searches B's own catalog in B's own database", async () => {
    const result = await findAs(asB, "a drink that keeps without a fridge");
    expect(result.structuredContent!.products[0]!.name).toBe("Mango Juice 1L x12");
    expect(leaked(everything(result), t.aMarkers)).toEqual([]);
  });
});
