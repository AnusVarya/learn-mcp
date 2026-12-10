import { readFile } from "node:fs/promises";
import { type Embedder, embeddingsSetting, testEmbedder } from "../src/search/embeddings.ts";
import { POLICY_SEARCH_SQL, THRESHOLDS } from "../src/search/search.ts";
import { companyConnection, readOnlyAs } from "./company-connection.ts";
import {
  type Baseline,
  belowBaseline,
  type EvalQuestion,
  parseQuestionSet,
  type Ranked,
  scoreQuestion,
  summarize,
  thresholdWindow,
} from "./retrieval-score.ts";
import { workersAiRestEmbedder } from "./workers-ai.ts";

// npm run eval:retrieval -- indus-wholesale=<org ID> margalla-mart=<org ID>
//
// Asks every question in evals/retrieval.json as its company, the way
// search_sales_policy does: the question embedded with the model the Worker
// uses (bge-m3, unless EMBEDDINGS=test), then the company's passages searched
// as stockroom_app, in a read-only transaction with the company set, in the
// company's own database. It reports, against evals/baseline.json:
//   found in the top three   (answerable questions)
//   abstained when it should (off-topic questions)
// and the similarities, to choose the threshold (src/search/search.ts). It
// fails (exit code 1) if either number drops below the baseline.
//
// It also compares search by meaning with search by words (Postgres full
// text) and the two merged (hybrid, reciprocal rank fusion, lesson 19.14),
// on the question set and on the product-code questions, so you can decide
// whether hybrid search helps. Nothing here changes any data.
//
// Connections: the same stockroom_app strings `npm run dev` uses, from .env
// (CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<binding>), so it measures
// your dev branch. Load the policies there first with npm run embed.

const NEAREST = 10; // how far down the meaning ranking to look for the expected rule
const RRF_K = 60; // reciprocal rank fusion's constant (lesson 19.14)

const WORD_SEARCH_SQL = `
  SELECT document_id, line, ts_rank(to_tsvector('english', content), query)::float8 AS similarity
  FROM policy_passages, websearch_to_tsquery('english', $2) AS query
  WHERE org_id = $1 AND to_tsvector('english', content) @@ query
  ORDER BY similarity DESC, document_id, line
  LIMIT $3`;

/** The question's words, joined with "or", for search by words. Codes such as SAF-1G stay whole. */
const wordQuery = (question: string) =>
  (question.toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? []).join(" or ");

/** Reciprocal rank fusion: each list adds 1 / (60 + rank) to a passage's score. */
function hybrid(meaning: Ranked, words: Ranked): Ranked {
  const scores = new Map<string, { document_id: string; line: number; similarity: number }>();
  for (const list of [meaning, words]) {
    list.forEach((p, i) => {
      const key = `${p.document_id}:${p.line}`;
      const entry = scores.get(key) ?? { document_id: p.document_id, line: p.line, similarity: 0 };
      entry.similarity += 1 / (RRF_K + i + 1);
      scores.set(key, entry);
    });
  }
  return [...scores.values()].sort((a, b) => b.similarity - a.similarity);
}

// ---------------------------------------------------------------------------

const companyIds = new Map<string, string>();
for (const arg of process.argv.slice(2)) {
  const [company, orgId] = arg.split("=");
  if (!company || !orgId || !/^[A-Za-z0-9_-]{1,64}$/.test(orgId)) {
    console.error("Usage: npm run eval:retrieval -- indus-wholesale=<org ID> margalla-mart=<org ID>");
    process.exit(1);
  }
  companyIds.set(company, orgId);
}

const set = parseQuestionSet(JSON.parse(await readFile(new URL("../evals/retrieval.json", import.meta.url), "utf8")));
const baseline = JSON.parse(await readFile(new URL("../evals/baseline.json", import.meta.url), "utf8")) as Baseline;
const missing = set.companies.filter((c) => !companyIds.has(c));
if (missing.length > 0) {
  console.error(`Give an org ID for: ${missing.join(", ")}. Usage: npm run eval:retrieval -- ${set.companies.map((c) => `${c}=<org ID>`).join(" ")}`);
  process.exit(1);
}

const embedder: Embedder =
  embeddingsSetting(process.env.EMBEDDINGS) === "test"
    ? testEmbedder
    : workersAiRestEmbedder(process.env.WORKERS_AI_ACCOUNT_ID, process.env.WORKERS_AI_API_TOKEN);
const threshold = THRESHOLDS[embedder.model];
if (threshold === undefined) throw new Error(`No threshold for ${embedder.model} in src/search/search.ts.`);

try {
  const all = [...set.questions, ...set.codeQuestions];
  const vectors = await embedder.embed(all.map((q) => q.question));
  const connections = new Map<string, Awaited<ReturnType<typeof companyConnection>>>();
  for (const company of set.companies) connections.set(company, await companyConnection(companyIds.get(company)!));

  type Row = { q: EvalQuestion; meaning: Ranked; words: Ranked };
  const rows: Row[] = [];
  for (const [i, q] of all.entries()) {
    const orgId = companyIds.get(q.company)!;
    const { connectorUrl } = connections.get(q.company)!;
    const { meaning, words } = await readOnlyAs(connectorUrl, orgId, async (db) => ({
      meaning: (await db.query(POLICY_SEARCH_SQL, [orgId, `[${vectors[i]!.join(",")}]`, embedder.model, NEAREST])).rows as Ranked,
      words: (await db.query(WORD_SEARCH_SQL, [orgId, wordQuery(q.question), NEAREST])).rows as Ranked,
    }));
    if (meaning.length === 0) {
      throw new Error(`${q.company} (${orgId}) has no passages embedded with ${embedder.model}. Run npm run embed first.`);
    }
    rows.push({ q, meaning, words });
  }

  const byMeaning = rows.map((r) => scoreQuestion(r.q, r.meaning, threshold));
  // Words have no similarity scale and hybrid has its own, so both keep their
  // top three outright; hybrid abstains only when meaning abstains and no
  // word matched.
  const byWords = rows.map((r) => scoreQuestion(r.q, r.words.map((p) => ({ ...p, similarity: 1 })), 0.5));
  const byHybrid = rows.map((r) => {
    const keptByMeaning = r.meaning.some((p) => p.similarity >= threshold);
    const merged = keptByMeaning || r.words.length > 0 ? hybrid(r.meaning, r.words).map((p) => ({ ...p, similarity: 1 })) : [];
    return scoreQuestion(r.q, merged, 0.5);
  });

  const mark = (pass: boolean) => (pass ? "yes" : "NO");
  const show = (from: number, to: number) =>
    console.table(
      byMeaning.slice(from, to).map((m, k) => {
        const i = from + k;
        return {
          company: m.company,
          question: m.question.length > 52 ? `${m.question.slice(0, 50)}…` : m.question,
          expected: m.expect === "abstain" ? "abstain" : `${m.expect.document}:${m.expect.line}`,
          "meaning top 3": m.kept.map((p) => `${p.document_id}:${p.line} ${p.similarity}`).join(", ") || "(abstained)",
          "expected sim": m.expectedSimilarity,
          best: m.best,
          meaning: mark(m.pass),
          words: mark(byWords[i]!.pass),
          hybrid: mark(byHybrid[i]!.pass),
        };
      }),
    );

  const n = set.questions.length;
  console.log(`\nQuestion set, embedded with ${embedder.model}, threshold ${threshold}:`);
  show(0, n);
  const summary = summarize(byMeaning.slice(0, n));
  const line = (name: string, s: ReturnType<typeof summarize>) =>
    `  ${name.padEnd(8)} found in the top three ${s.found}/${s.answerable}, abstained when it should ${s.abstained}/${s.offTopic}`;
  console.log(line("meaning", summary));
  console.log(line("words", summarize(byWords.slice(0, n))));
  console.log(line("hybrid", summarize(byHybrid.slice(0, n))));
  console.log(`\nThreshold: ${thresholdWindow(byMeaning.slice(0, n)).advice}`);

  if (set.codeQuestions.length > 0) {
    console.log("\nProduct-code questions (not in the pass mark):");
    show(n, all.length);
    const codes = (results: typeof byMeaning) => results.slice(n).filter((r) => r.pass).length;
    console.log(
      `  found in the top three: meaning ${codes(byMeaning)}/${set.codeQuestions.length}, ` +
        `words ${codes(byWords)}/${set.codeQuestions.length}, hybrid ${codes(byHybrid)}/${set.codeQuestions.length}`,
    );
  }

  const problems = belowBaseline(summary, baseline, embedder.model);
  if (problems.length > 0) {
    console.error(`\nFAIL against evals/baseline.json: ${problems.join("; ")}.`);
    process.exitCode = 1;
  } else {
    console.log(`\nPASS: at or above the pass mark in evals/baseline.json for ${embedder.model}.`);
  }
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
