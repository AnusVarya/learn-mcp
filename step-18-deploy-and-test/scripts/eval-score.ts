import * as z from "zod";

// Scoring the tool-choice eval set (evals/prompts.json), the same way in
// `npm run evals` and in CI (test/eval-set.test.ts). Pure functions only: no
// network and no files, so the tests can run every rule here for free.

const Who = z.enum(["manager", "staff"]);

const EvalPrompt = z.strictObject({
  id: z.string().regex(/^p\d{2}$/),
  who: Who,
  prompt: z.string().min(1).max(4_000),
  expect: z.strictObject({
    /** The tool the model should call, or null when it should call none. */
    tool: z.string().nullable(),
    /** The arguments that must be there (see the matchers below). Arguments not listed aren't checked. */
    args: z.record(z.string(), z.unknown()),
    /** The widget that tool shows, by name (ui://stockroom/<name>.html), or null. */
    widget: z.string().nullable(),
  }),
  /** Tools that also answer the prompt. Choosing one is "alt": not wrong, but a sign two tools overlap. */
  also_ok: z.array(z.string()).optional(),
  /** Part of the short live run through the MCP connector, which really calls the tools. Read-only tools only. */
  live: z.boolean().optional(),
  why: z.string().min(1),
});
export type EvalPrompt = z.infer<typeof EvalPrompt>;

const PromptSet = z.object({ _about: z.string(), prompts: z.array(EvalPrompt).min(1) });

/** Reads evals/prompts.json, refusing a malformed set or two prompts with one ID. */
export function parsePromptSet(json: string): EvalPrompt[] {
  const { prompts } = PromptSet.parse(JSON.parse(json));
  const ids = new Set(prompts.map((p) => p.id));
  if (ids.size !== prompts.length) throw new Error("evals/prompts.json: two prompts share an id");
  return prompts;
}

// --- Dates -----------------------------------------------------------------

const iso = (date: Date) => date.toISOString().slice(0, 10);

/** The date tokens a prompt's arguments may use, for a run on `today` (UTC). */
export function datesFor(today: Date): Record<string, string> {
  const y = today.getUTCFullYear();
  const m = today.getUTCMonth(); // 0 to 11
  return {
    $TODAY: iso(today),
    $THIS_YEAR_START: `${y}-01-01`,
    $LAST_MONTH_START: iso(new Date(Date.UTC(y, m - 1, 1))),
    $LAST_MONTH_END: iso(new Date(Date.UTC(y, m, 0))), // day 0 of this month is the last day of the one before
    $LAST_YEAR_START: `${y - 1}-01-01`,
    $LAST_YEAR_END: `${y - 1}-12-31`,
  };
}

// --- Matching arguments ------------------------------------------------------

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const show = (value: unknown) => (value === undefined ? "nothing" : JSON.stringify(value));

/**
 * What's wrong with `actual` compared with `expected`, as readable reasons
 * (empty when it matches). See evals/prompts.json's _about for the matchers.
 */
export function mismatches(expected: unknown, actual: unknown, dates: Record<string, string>, path = "args"): string[] {
  if (expected === "$ANY") return actual === undefined ? [`${path}: missing`] : [];
  if (expected === "$ABSENT") return actual === undefined ? [] : [`${path}: should be left out, got ${show(actual)}`];
  if (typeof expected === "string" && expected in dates) return mismatches(dates[expected], actual, dates, path);

  if (isObject(expected) && "$contains" in expected) {
    const part = String(expected.$contains).toLowerCase();
    return typeof actual === "string" && actual.toLowerCase().includes(part) ? [] : [`${path}: should contain "${part}", got ${show(actual)}`];
  }
  if (isObject(expected) && "$oneOf" in expected && Array.isArray(expected.$oneOf)) {
    const options = expected.$oneOf;
    return options.some((option) => mismatches(option, actual, dates, path).length === 0)
      ? []
      : [`${path}: should be one of ${show(options)}, got ${show(actual)}`];
  }

  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return [`${path}: should be a list, got ${show(actual)}`];
    if (actual.length !== expected.length) return [`${path}: should have ${expected.length} items, got ${actual.length}`];
    // Any order: each expected item takes the first unused actual item it matches.
    const unused = [...actual];
    const problems: string[] = [];
    expected.forEach((item, i) => {
      const at = unused.findIndex((candidate) => mismatches(item, candidate, dates).length === 0);
      if (at === -1) problems.push(`${path}[${i}]: no item matches ${show(item)}`);
      else unused.splice(at, 1);
    });
    return problems;
  }

  if (isObject(expected)) {
    if (!isObject(actual)) return [`${path}: should be an object, got ${show(actual)}`];
    return Object.entries(expected).flatMap(([key, value]) => mismatches(value, actual[key], dates, `${path}.${key}`));
  }

  if (typeof expected === "string") {
    return typeof actual === "string" && actual.trim().toLowerCase() === expected.trim().toLowerCase()
      ? []
      : [`${path}: should be ${show(expected)}, got ${show(actual)}`];
  }
  return actual === expected ? [] : [`${path}: should be ${show(expected)}, got ${show(actual)}`];
}

// --- Verdicts ----------------------------------------------------------------

/** What the model did with a prompt: the first tool it called and with what, or no tool. */
export type Choice = { tool: string | null; args: Record<string, unknown> };

export type Verdict =
  | "pass" // the expected tool, with the expected arguments
  | "alt" // a tool from also_ok: answers the prompt, but shows an overlap
  | "bad_args" // the expected tool, with wrong or missing arguments
  | "wrong_tool"
  | "no_tool" // answered or asked a question without calling a tool
  | "error"; // the API call failed

export type Scored = { verdict: Verdict; problems: string[]; widget: string | null; widgetOk: boolean | null };

/** The widget a tool shows, from its _meta.ui.resourceUri (ui://stockroom/<name>.html), or null. */
export function widgetFromMeta(meta: unknown): string | null {
  const uri = isObject(meta) && isObject(meta.ui) ? meta.ui.resourceUri : undefined;
  const match = typeof uri === "string" ? /^ui:\/\/stockroom\/([a-z0-9-]+)\.html$/.exec(uri) : null;
  return match?.[1] ?? null;
}

export function scoreChoice(
  prompt: EvalPrompt,
  choice: Choice,
  widgetOf: (tool: string) => string | null,
  dates: Record<string, string>,
): Scored {
  const widget = choice.tool ? widgetOf(choice.tool) : null;
  const widgetOk = choice.tool ? widget === prompt.expect.widget : null;
  const base = { widget, widgetOk };

  if (prompt.expect.tool === null) {
    return choice.tool === null ? { ...base, verdict: "pass", problems: [] } : { ...base, verdict: "wrong_tool", problems: [`called ${choice.tool}`] };
  }
  if (choice.tool === null) return { ...base, verdict: "no_tool", problems: ["called no tool"] };
  if (choice.tool === prompt.expect.tool) {
    const problems = mismatches(prompt.expect.args, choice.args, dates);
    return { ...base, verdict: problems.length === 0 ? "pass" : "bad_args", problems };
  }
  if (prompt.also_ok?.includes(choice.tool)) return { ...base, verdict: "alt", problems: [`chose ${choice.tool}`] };
  return { ...base, verdict: "wrong_tool", problems: [`chose ${choice.tool}`] };
}

// --- Reporting ---------------------------------------------------------------

export type ChoiceResult = { prompt: EvalPrompt; run: number; choice: Choice | null; scored: Scored | null; error?: string };

export type LiveResult = {
  prompt: EvalPrompt;
  /** Every tool the model called through the connector, in order. */
  called: string[];
  toolErrors: number;
  verdict: "pass" | "alt" | "wrong_tool" | "no_tool" | "tool_error" | "error";
  note: string;
};

export function liveVerdict(prompt: EvalPrompt, called: string[], toolErrors: number): LiveResult["verdict"] {
  const first = called[0];
  if (first === undefined) return prompt.expect.tool === null ? "pass" : "no_tool";
  if (toolErrors > 0) return "tool_error";
  if (first === prompt.expect.tool) return "pass";
  return prompt.also_ok?.includes(first) ? "alt" : "wrong_tool";
}

/** Each expected tool the model swapped for another, with how often: the raw material for the tool-set review. */
export function confusions(results: ChoiceResult[]): Array<{ expected: string; chosen: string; count: number; prompts: string[] }> {
  const pairs = new Map<string, { expected: string; chosen: string; count: number; prompts: string[] }>();
  for (const r of results) {
    if (!r.scored || (r.scored.verdict !== "wrong_tool" && r.scored.verdict !== "alt")) continue;
    const expected = r.prompt.expect.tool ?? "(no tool)";
    const chosen = r.choice?.tool ?? "(no tool)";
    const key = `${expected}→${chosen}`;
    const pair = pairs.get(key) ?? { expected, chosen, count: 0, prompts: [] };
    pair.count += 1;
    if (!pair.prompts.includes(r.prompt.id)) pair.prompts.push(r.prompt.id);
    pairs.set(key, pair);
  }
  return [...pairs.values()].sort((a, b) => b.count - a.count || a.expected.localeCompare(b.expected));
}

const cell = (text: string, max = 70) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return (flat.length > max ? `${flat.slice(0, max - 1)}…` : flat).replace(/\|/g, "\\|");
};
const mark = (ok: boolean | null) => (ok === null ? "–" : ok ? "✓" : "✗");

export function choiceTable(results: ChoiceResult[]): string {
  const rows = results.map((r) => {
    const s = r.scored;
    const args = s ? (s.verdict === "pass" ? "✓" : s.verdict === "bad_args" ? cell(s.problems.join("; "), 90) : "–") : "–";
    return `| ${r.prompt.id}${r.run > 1 ? `#${r.run}` : ""} | ${r.prompt.who} | ${cell(r.prompt.prompt)} | ${r.prompt.expect.tool ?? "(none)"} | ${r.error ? "error" : (r.choice?.tool ?? "(none)")} | ${args} | ${s ? mark(s.widgetOk) : "–"} | **${r.error ? "error" : s?.verdict}** |`;
  });
  return ["| ID | Who | Prompt | Expected | Chosen | Arguments | Widget | Verdict |", "|---|---|---|---|---|---|---|---|", ...rows].join("\n");
}

export function liveTable(results: LiveResult[]): string {
  const rows = results.map(
    (r) =>
      `| ${r.prompt.id} | ${cell(r.prompt.prompt)} | ${r.prompt.expect.tool ?? "(none)"} | ${r.called.join(", ") || "(none)"} | ${r.toolErrors} | **${r.verdict}** | ${cell(r.note, 80)} |`,
  );
  return ["| ID | Prompt | Expected | Called | Tool errors | Verdict | Note |", "|---|---|---|---|---|---|---|", ...rows].join("\n");
}

/** Counts by verdict, as one line such as "24 pass, 3 alt, 2 wrong_tool, 1 bad_args (of 30)". */
export function tally(verdicts: string[]): string {
  const counts = new Map<string, number>();
  for (const v of verdicts) counts.set(v, (counts.get(v) ?? 0) + 1);
  const order = ["pass", "alt", "bad_args", "wrong_tool", "no_tool", "tool_error", "error"];
  const parts = order.filter((v) => counts.has(v)).map((v) => `${counts.get(v)} ${v}`);
  return `${parts.join(", ")} (of ${verdicts.length})`;
}

// --- The release gate (step 18) ---------------------------------------------
//
// CI runs `npm run evals` against staging before a production release, and
// scripts/eval-gate.ts compares the run with evals/ci-baseline.json: a run you
// reviewed and committed. A model's choices vary, so the gate allows a few
// passes to slip (allowedDrop, per part) and blocks the release past that.
// Raise the baseline when the score improves; never lower it to let a change
// through (the same rule as evals/baseline.json for retrieval).

/** How many results each verdict got, such as { pass: 80, alt: 6, wrong_tool: 4 }. */
export function countVerdicts(verdicts: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const v of verdicts) counts[v] = (counts[v] ?? 0) + 1;
  return counts;
}

/**
 * Which prompt set a run used, as a SHA-256 of its parsed content, so line
 * endings and spacing (Git on Windows may turn LF into CRLF) don't change it.
 * A baseline recorded with other prompts can't be compared with this run.
 */
export async function promptSetFingerprint(json: string): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(parsePromptSet(json)));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const Counts = z.record(z.string(), z.number().int().min(0));

/** What `npm run evals` writes next to its results table: counts only, never a tool's data. */
export const EvalSummary = z.strictObject({
  model: z.string().min(1),
  server: z.string().min(1),
  promptsSha256: z.string().regex(/^[0-9a-f]{64}$/),
  runs: z.number().int().min(1).max(5),
  /** True when --only picked some prompts: such a run can't be compared with the baseline. */
  partial: z.boolean(),
  choice: Counts.nullable(),
  live: Counts.nullable(),
});
export type EvalSummary = z.infer<typeof EvalSummary>;

const BaselinePart = z.strictObject({
  /** Passes in the reviewed run. */
  pass: z.number().int().min(0),
  /** Results in that run (prompts times runs). */
  of: z.number().int().min(1),
  /** How many fewer passes still count as no drop: the model's run-to-run noise. */
  allowedDrop: z.number().int().min(0),
});

/** evals/ci-baseline.json. A part is null until a reviewed run is recorded for it. */
export const EvalBaseline = z.strictObject({
  _about: z.string(),
  model: z.string().min(1),
  promptsSha256: z.string().regex(/^[0-9a-f]{64}$/),
  runs: z.number().int().min(1).max(5),
  choice: BaselinePart.nullable(),
  live: BaselinePart.nullable(),
});
export type EvalBaseline = z.infer<typeof EvalBaseline>;

export type GateResult = { ok: boolean; lines: string[] };

/** Decides whether a run against staging may go on to production, and says why in plain lines. */
export function gateRelease(summary: EvalSummary, baseline: EvalBaseline): GateResult {
  const blocked: string[] = [];
  const notes: string[] = [];
  const record = "Record a new baseline from a run you've reviewed (npm run evals:baseline, evals/README.md) and commit it.";

  if (summary.partial) blocked.push("The run used --only, so it didn't ask every prompt.");
  if (summary.model !== baseline.model) blocked.push(`The run used ${summary.model}, but the baseline was recorded with ${baseline.model}. ${record}`);
  if (summary.runs !== baseline.runs) blocked.push(`The run asked each prompt ${summary.runs} time(s), the baseline ${baseline.runs}. Run with --runs ${baseline.runs}.`);
  if (summary.promptsSha256 !== baseline.promptsSha256) blocked.push(`evals/prompts.json has changed since the baseline was recorded. ${record}`);

  for (const part of ["choice", "live"] as const) {
    const label = part === "choice" ? "Choice only" : "Live, read-only";
    const counts = summary[part];
    const base = baseline[part];
    if (!base) {
      blocked.push(`${label}: there is no baseline yet. ${record}`);
      continue;
    }
    if (!counts) {
      blocked.push(`${label}: the run skipped this part.`);
      continue;
    }
    const of = Object.values(counts).reduce((a, b) => a + b, 0);
    const pass = counts.pass ?? 0;
    const errors = counts.error ?? 0;
    const line = `${label}: ${pass} of ${of} passed (baseline ${base.pass} of ${base.of}, up to ${base.allowedDrop} fewer allowed).`;
    if (of !== base.of) blocked.push(`${line} The run had ${of} results, the baseline ${base.of}, so they can't be compared.`);
    else if (errors > 0) blocked.push(`${line} ${errors} call(s) failed (the Claude API or the server), so the score can't be trusted: re-run the job.`);
    else if (pass < base.pass - base.allowedDrop) blocked.push(`${line} That's a drop: compare the results table with the baseline's to see which prompts changed.`);
    else {
      notes.push(line);
      if (pass > base.pass) notes.push(`${label}: better than the baseline. If this holds, raise it (npm run evals:baseline).`);
    }
  }
  return blocked.length === 0
    ? { ok: true, lines: ["Release allowed: the evals held up against staging.", ...notes] }
    : { ok: false, lines: ["Release blocked:", ...blocked.map((b) => `- ${b}`), ...notes.map((n) => `- ${n}`)] };
}
