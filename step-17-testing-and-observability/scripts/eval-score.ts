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
