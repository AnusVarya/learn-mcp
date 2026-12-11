import type { Client as McpClient } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import baselineJson from "../evals/baseline.json?raw";
import questionSetJson from "../evals/retrieval.json?raw";
import indusCredit from "../policies/indus-wholesale/credit-terms.md?raw";
import indusDiscounts from "../policies/indus-wholesale/discounts.md?raw";
import indusManifest from "../policies/indus-wholesale/manifest.json?raw";
import indusOld from "../policies/indus-wholesale/old-discounts-2025.md?raw";
import indusReturns from "../policies/indus-wholesale/returns.md?raw";
import margallaCredit from "../policies/margalla-mart/credit-terms.md?raw";
import margallaDiscounts from "../policies/margalla-mart/discounts.md?raw";
import margallaManifest from "../policies/margalla-mart/manifest.json?raw";
import margallaReturns from "../policies/margalla-mart/returns.md?raw";
import { loadCompanyPolicies, type PolicyFile } from "../scripts/policy-loader";
import {
  type Baseline,
  belowBaseline,
  parseQuestionSet,
  type QuestionResult,
  scoreQuestion,
  summarize,
} from "../scripts/retrieval-score";
import { TEST_MODEL, testEmbedder } from "../src/search/embeddings";
import { connect } from "./helpers";
import { asOwnerFor } from "./pg";
import { type Tenants, twoTenants } from "./tenancy/fixtures";

// The retrieval question set in CI (book lesson 19.16): the real policy
// files, loaded the way npm run embed loads them, and every question asked
// through search_sales_policy as its company, with the test embedder. If a
// change to splitting, search, the threshold or the policies makes either
// number drop below evals/baseline.json, this fails like any other test.
// (npm run eval:retrieval measures the same set with the real model.)

const set = parseQuestionSet(JSON.parse(questionSetJson));
const baseline = JSON.parse(baselineJson) as Baseline;

/** The files each company's manifest says count, as npm run embed reads them. */
function countingFiles(folder: string, manifestJson: string, texts: Record<string, string>): PolicyFile[] {
  const manifest = JSON.parse(manifestJson) as { documents: Array<{ file: string; documentId: string; counts: boolean }> };
  return manifest.documents
    .filter((d) => d.counts)
    .map((d) => {
      const text = texts[d.file];
      if (text === undefined) throw new Error(`Import policies/${folder}/${d.file} in this test.`);
      return { documentId: d.documentId, source: `policies/${folder}/${d.file}`, text };
    });
}

const POLICIES = {
  "indus-wholesale": countingFiles("indus-wholesale", indusManifest, {
    "discounts.md": indusDiscounts,
    "returns.md": indusReturns,
    "credit-terms.md": indusCredit,
    "old-discounts-2025.md": indusOld,
  }),
  "margalla-mart": countingFiles("margalla-mart", margallaManifest, {
    "discounts.md": margallaDiscounts,
    "returns.md": margallaReturns,
    "credit-terms.md": margallaCredit,
  }),
} as const;

type SearchResult = {
  structuredContent?: { passages: Array<{ document_id: string; line: number; similarity: number }>; threshold: number };
};

let t: Tenants;
const clients = new Map<string, McpClient>();
let results: QuestionResult[] = [];

beforeAll(async () => {
  // Indus Wholesale on the shared tier, Margalla Mart on the dedicated one.
  t = await twoTenants("retrieval");
  const orgs = { "indus-wholesale": t.a, "margalla-mart": t.b } as const;
  await Promise.all([
    asOwnerFor(t.a.orgId, (db) => loadCompanyPolicies(db, t.a.orgId, POLICIES["indus-wholesale"], testEmbedder)),
    asOwnerFor(t.b.orgId, (db) => loadCompanyPolicies(db, t.b.orgId, POLICIES["margalla-mart"], testEmbedder), "enterprise"),
  ]);
  for (const [company, org] of Object.entries(orgs)) clients.set(company, await connect(org.ctx));

  results = [];
  for (const q of set.questions) {
    const result = (await clients.get(q.company)!.callTool({
      name: "search_sales_policy",
      arguments: { question: q.question },
    })) as SearchResult;
    const found = result.structuredContent;
    if (!found) throw new Error(`search_sales_policy gave no result for "${q.question}".`);
    results.push(scoreQuestion(q, found.passages, found.threshold));
  }
});
afterAll(async () => {
  await Promise.all([...clients.values()].map((c) => c.close()));
});

describe("the retrieval question set", () => {
  it("has five answerable questions and one off-topic question for each company", () => {
    expect(set.questions).toHaveLength(12);
    for (const company of set.companies) {
      const own = set.questions.filter((q) => q.company === company);
      expect(own.filter((q) => q.expect !== "abstain"), company).toHaveLength(5);
      expect(own.filter((q) => q.expect === "abstain"), company).toHaveLength(1);
    }
  });

  it("expects only rules that exist, on the lines the policy files have them", () => {
    for (const q of [...set.questions, ...set.codeQuestions]) {
      if (q.expect === "abstain") continue;
      const { document, line } = q.expect;
      const file = POLICIES[q.company as keyof typeof POLICIES].find((f) => f.documentId === document);
      expect(file, `${q.company}/${document}`).toBeDefined();
      expect(file!.text.replace(/\r\n?/g, "\n").split("\n")[line - 1], `${q.company} ${document}:${line}`).toMatch(/^\s*\d+\.\s/);
    }
  });

  it("keeps its pass mark with the test embedder (evals/baseline.json)", () => {
    const summary = summarize(results);
    const failed = results.filter((r) => !r.pass).map((r) => `${r.company}: "${r.question}" (best ${r.best})`);
    expect(belowBaseline(summary, baseline, TEST_MODEL), `failed: ${failed.join("; ")}`).toEqual([]);
  });
});
