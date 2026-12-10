import { beforeAll, describe, expect, it } from "vitest";
import { embedProductDescriptions, loadCompanyPolicies, type PolicyFile } from "../scripts/policy-loader";
import { testEmbedder, TEST_MODEL } from "../src/search/embeddings";
import { twoCompanies, type Companies } from "./matrix";
import { asOwnerFor, inRolledBackTransaction, setTenant, sqlErrorCode } from "./pg";

// npm run embed's database half (scripts/policy-loader.ts), with the test
// embedder: one passage per rule, replaced not duplicated, kept to one
// company, and refused when the text changes but the embedding doesn't.

const discounts = (limit: number): PolicyFile => ({
  documentId: "discounts",
  source: "policies/test/discounts.md",
  text: `# Discounts\n\n1. A sales rep may give up to ${limit}% off without asking.\n2. Saffron is never discounted.\n`,
});
const returns: PolicyFile = {
  documentId: "returns",
  source: "policies/test/returns.md",
  text: "# Returns\n\n1. Unopened goods may be returned within 14 days.\n2. Opened goods can't be returned.\n3. Refunds are a credit note.\n",
};

let companies: Companies;

beforeAll(async () => {
  companies = await twoCompanies("loader");
  await asOwnerFor(companies.a, (db) => loadCompanyPolicies(db, companies.a, [discounts(10), returns], testEmbedder));
  await asOwnerFor(companies.b, (db) => loadCompanyPolicies(db, companies.b, [discounts(5)], testEmbedder));
});

type Row = { document_id: string; line: number; content: string; embedding_model: string };
const passagesAs = (company: string) =>
  inRolledBackTransaction(async (db) => {
    await setTenant(db, company);
    return (
      await db.query<Row>(
        "SELECT document_id, line, content, embedding_model FROM policy_passages ORDER BY document_id, line",
      )
    ).rows;
  }, "connector");

describe("loading a company's policies", () => {
  it("stores one passage per rule, cited by line, with the model that embedded it", async () => {
    const rows = await passagesAs(companies.a);
    expect(rows.map((r) => `${r.document_id}:${r.line}`)).toEqual([
      "discounts:3",
      "discounts:4",
      "returns:3",
      "returns:4",
      "returns:5",
    ]);
    expect(rows.every((r) => r.embedding_model === TEST_MODEL)).toBe(true);
  });

  it("stores vectors of exactly 1,024 numbers", async () => {
    const dims = await inRolledBackTransaction(async (db) => {
      await setTenant(db, companies.a);
      return (await db.query<{ d: number }>("SELECT DISTINCT vector_dims(embedding) AS d FROM policy_passages")).rows;
    });
    expect(dims).toEqual([{ d: 1024 }]);
  });

  it("keeps each company to its own policies: B's 5% rule never shows up for A", async () => {
    const a = await passagesAs(companies.a);
    const b = await passagesAs(companies.b);
    expect(a.find((r) => r.document_id === "discounts" && r.line === 3)?.content).toContain("10%");
    expect(b.find((r) => r.document_id === "discounts" && r.line === 3)?.content).toContain("5%");
    expect(a.some((r) => r.content.includes("5% off"))).toBe(false);
    expect(b.some((r) => r.document_id === "returns")).toBe(false);
  });

  it("replaces on a second run, and removes a document that no longer counts", async () => {
    const report = await inRolledBackTransaction(async (db) => {
      const result = await loadCompanyPolicies(db, companies.a, [discounts(12)], testEmbedder);
      const { rows } = await db.query<{ document_id: string; n: number }>(
        "SELECT document_id, count(*)::int AS n FROM policy_passages WHERE org_id = $1 GROUP BY document_id",
        [companies.a],
      );
      return { result, rows };
    });
    expect(report.result.removed).toEqual(["returns"]);
    expect(report.rows).toEqual([{ document_id: "discounts", n: 2 }]);
  });

  it("refuses to change a rule's text without embedding it again (stale embedding)", async () => {
    const code = await inRolledBackTransaction(async (db) => {
      await setTenant(db, companies.a);
      return sqlErrorCode(
        db,
        "UPDATE policy_passages SET content = 'Up to 50% off.' WHERE org_id = $1 AND document_id = 'discounts' AND line = 3",
        [companies.a],
      );
    });
    expect(code).toBe("23514"); // CHECK embedding_matches_content
  });

  it("lets the connector compare vectors with <=> (migration 0011's grant), for its own company only", async () => {
    const rows = await inRolledBackTransaction(async (db) => {
      await setTenant(db, companies.a);
      return (
        await db.query<{ org_id: string; distance: number }>(
          "SELECT org_id, embedding <=> embedding AS distance FROM policy_passages",
        )
      ).rows;
    }, "connector");
    expect(rows.length).toBe(5);
    expect(rows.every((r) => r.org_id === companies.a && Math.abs(r.distance) < 1e-6)).toBe(true);
  });
});

describe("vector indexes (migration 0012)", () => {
  it("has an HNSW cosine index on both embedding columns, matching the <=> operator the searches use", async () => {
    const indexes = await inRolledBackTransaction(async (db) =>
      (
        await db.query<{ indexname: string; indexdef: string }>(
          `SELECT indexname, indexdef FROM pg_indexes
           WHERE indexname IN ('policy_passages_embedding_hnsw', 'products_description_embedding_hnsw') ORDER BY indexname`,
        )
      ).rows,
    );
    expect(indexes.map((i) => i.indexname)).toEqual(["policy_passages_embedding_hnsw", "products_description_embedding_hnsw"]);
    for (const index of indexes) expect(index.indexdef).toMatch(/USING hnsw \(\w+ vector_cosine_ops\)/);
  });
});

describe("embedding product descriptions", () => {
  it("embeds every described product once, then has nothing left to do", async () => {
    const counts = await inRolledBackTransaction(async (db) => {
      const first = await embedProductDescriptions(db, companies.a, testEmbedder);
      const again = await embedProductDescriptions(db, companies.a, testEmbedder);
      const { rows } = await db.query<{ products: number; missing: number }>(
        `SELECT count(*)::int AS products, count(*) FILTER (WHERE description_embedding IS NULL)::int AS missing
         FROM products WHERE org_id = $1`,
        [companies.a],
      );
      return { first, again, products: rows[0]?.products, missing: rows[0]?.missing };
    });
    // Every sample product has a description (migration 0011), copied by the seed.
    expect(counts.products).toBeGreaterThan(0);
    expect(counts.first).toBe(counts.products);
    expect(counts.again).toBe(0);
    expect(counts.missing).toBe(0);
  });
});
