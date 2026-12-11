// Scoring the retrieval question set (book lesson 19.16), the same way in CI
// (test/retrieval-eval.test.ts, test embedder) and on your machine (npm run
// eval:retrieval, bge-m3). Two measures:
//   found in the top three: for each question the policies answer, is the
//     expected rule among the passages the search kept (at most three, all at
//     or above the threshold)?
//   abstained when it should: for each off-topic question, did the search
//     keep nothing?
// It checks retrieval only, not what the model then says (that's the answer
// check in NOTES.md, done by a person).
//
// No imports: scripts/ runs straight in Node.js, and the tests import it too.

export type Expectation = { document: string; line: number } | "abstain";

export type EvalQuestion = {
  /** A company key in the question set, such as "indus-wholesale". */
  company: string;
  question: string;
  expect: Expectation;
};

export type QuestionSet = {
  companies: string[];
  questions: EvalQuestion[];
  /** Questions with product codes, for comparing search by words and by meaning. Not part of the pass mark. */
  codeQuestions: EvalQuestion[];
};

/** One search's nearest passages, nearest first, before the threshold. */
export type Ranked = Array<{ document_id: string; line: number; similarity: number }>;

export type QuestionResult = EvalQuestion & {
  /** The passages the search kept: at or above the threshold, at most three. */
  kept: Ranked;
  /** The nearest passage's similarity, kept or not. */
  best: number | null;
  /** For a question the policies answer: the expected rule's similarity, if it came back at all. */
  expectedSimilarity: number | null;
  pass: boolean;
};

export type Summary = { found: number; answerable: number; abstained: number; offTopic: number };

/** The minimum the question set must keep scoring, per model (evals/baseline.json). */
export type Baseline = Record<string, { found: number; abstained: number }>;

/** Checks the question set's shape, so a typo fails loudly instead of quietly scoring less. */
export function parseQuestionSet(raw: unknown): QuestionSet {
  const set = raw as Partial<QuestionSet>;
  const fail = (why: string): never => {
    throw new Error(`evals/retrieval.json: ${why}`);
  };
  if (!Array.isArray(set.companies) || set.companies.length === 0) fail("list the companies.");
  const check = (q: EvalQuestion, where: string) => {
    if (!set.companies!.includes(q.company)) fail(`${where}: unknown company "${q.company}".`);
    if (typeof q.question !== "string" || q.question.trim().length < 3) fail(`${where}: the question is missing.`);
    const e = q.expect;
    if (e !== "abstain" && (typeof e !== "object" || typeof e.document !== "string" || !Number.isInteger(e.line))) {
      fail(`${where}: expect must be "abstain" or { "document": ..., "line": ... }.`);
    }
  };
  if (!Array.isArray(set.questions)) fail("questions must be a list.");
  set.questions!.forEach((q, i) => check(q, `question ${i + 1}`));
  (set.codeQuestions ?? []).forEach((q, i) => check(q, `code question ${i + 1}`));
  return { companies: set.companies!, questions: set.questions!, codeQuestions: set.codeQuestions ?? [] };
}

export function scoreQuestion(q: EvalQuestion, ranked: Ranked, threshold: number): QuestionResult {
  const kept = ranked.filter((p) => p.similarity >= threshold).slice(0, 3);
  const best = ranked[0]?.similarity ?? null;
  if (q.expect === "abstain") {
    return { ...q, kept, best, expectedSimilarity: null, pass: kept.length === 0 };
  }
  const { document, line } = q.expect;
  const isExpected = (p: Ranked[number]) => p.document_id === document && p.line === line;
  return {
    ...q,
    kept,
    best,
    expectedSimilarity: ranked.find(isExpected)?.similarity ?? null,
    pass: kept.some(isExpected),
  };
}

export function summarize(results: readonly QuestionResult[]): Summary {
  const answerable = results.filter((r) => r.expect !== "abstain");
  const offTopic = results.filter((r) => r.expect === "abstain");
  return {
    found: answerable.filter((r) => r.pass).length,
    answerable: answerable.length,
    abstained: offTopic.filter((r) => r.pass).length,
    offTopic: offTopic.length,
  };
}

/** The reasons a summary falls short of the baseline for its model; empty when it doesn't. */
export function belowBaseline(summary: Summary, baseline: Baseline, model: string): string[] {
  const mark = baseline[model];
  if (!mark) return [`evals/baseline.json has no pass mark for ${model}.`];
  const problems: string[] = [];
  if (summary.found < mark.found) problems.push(`found in the top three dropped to ${summary.found}, below ${mark.found}`);
  if (summary.abstained < mark.abstained) {
    problems.push(`correct abstentions dropped to ${summary.abstained}, below ${mark.abstained}`);
  }
  return problems;
}

/**
 * Where the threshold could go, from the similarities themselves: above every
 * off-topic question's best match, and at or below every expected rule's
 * similarity. When the two ranges overlap, no threshold gets both right.
 */
export function thresholdWindow(results: readonly QuestionResult[]): {
  highestOffTopic: number | null;
  lowestExpected: number | null;
  advice: string;
} {
  const offTopic = results.filter((r) => r.expect === "abstain").map((r) => r.best ?? 0);
  const expected = results.filter((r) => r.expect !== "abstain").map((r) => r.expectedSimilarity);
  const highestOffTopic = offTopic.length > 0 ? Math.max(...offTopic) : null;
  const missing = expected.filter((s) => s === null).length;
  const found = expected.filter((s): s is number => s !== null);
  const lowestExpected = found.length > 0 ? Math.min(...found) : null;
  let advice: string;
  if (missing > 0) {
    advice = `${missing} expected rule(s) weren't among the nearest passages at all: no threshold fixes that; look at the passages or the question.`;
  } else if (highestOffTopic === null || lowestExpected === null) {
    advice = "Need at least one off-topic and one answerable question to suggest a threshold.";
  } else if (highestOffTopic < lowestExpected) {
    const middle = Math.round(((highestOffTopic + lowestExpected) / 2) * 100) / 100;
    advice = `Any threshold above ${highestOffTopic} and at or below ${lowestExpected} gets every question right; the middle is about ${middle}.`;
  } else {
    advice = `No threshold gets every question right: an off-topic question scored ${highestOffTopic}, at or above an expected rule's ${lowestExpected}.`;
  }
  return { highestOffTopic, lowestExpected, advice };
}
