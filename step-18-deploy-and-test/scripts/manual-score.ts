import * as z from "zod";
import type { EvalPrompt } from "./eval-score.ts";

// The release gate without the Claude API (step 18, the zero-cost route).
//
// Each release gets a sheet of the 30 eval prompts (evals/prompts.json),
// evals/manual-runs/v<version>.md. You type every prompt into claude.ai and
// ChatGPT, connected to staging, and write down which tool each client chose
// on its FIRST try. CI's evals job reads the sheet (scripts/manual-evals.ts)
// and blocks the release when it isn't for this version, isn't finished, or a
// client's passes dropped below evals/manual-baseline.json by more than the
// allowance. Pure functions only, so test/manual-evals.test.ts checks them all.

export const CLIENTS = ["claude.ai", "ChatGPT"] as const;
export type Client = (typeof CLIENTS)[number];

/** What a cell may say: pass, alt, "fail: <tool_name>" or "fail: none". Backticks are ignored. */
export type Verdict = "pass" | "alt" | "fail";
export function readVerdict(cell: string): Verdict | null {
  const text = cell.replaceAll("`", "").trim().toLowerCase();
  if (text === "pass" || text === "alt") return text;
  if (/^fail:\s*(none|[a-z][a-z0-9_]*)$/.test(text)) return "fail";
  return null;
}

const escapeCell = (text: string) => text.replaceAll("|", "\\|").replaceAll("\n", " ⏎ ");

/** A blank sheet for one release, with the prompts exactly as the eval set has them. */
export function renderSheet(prompts: EvalPrompt[], version: string, server: string, fingerprint: string): string {
  const rows = prompts.map((p) => {
    const expected = p.expect.tool ? `\`${p.expect.tool}\`` : "(none)";
    const also = p.also_ok?.length ? ` (also ok: ${p.also_ok.map((t) => `\`${t}\``).join(", ")})` : "";
    return `| ${p.id} | ${p.who} | ${escapeCell(p.prompt)} | ${expected}${also} |  |  |  |`;
  });
  return [
    `# Manual eval run: v${version}`,
    "",
    "The release gate's evidence without the Claude API. Fill in every cell of the two client columns, then commit this file: CI's `evals` job checks it before a production release (evals/README.md).",
    "",
    "How to run it:",
    "",
    "1. Connect the **staging** server in claude.ai and in ChatGPT, as Admin A in Margalla Mart (CROSS-CLIENT-TEST-PLAN.md, section 0).",
    "2. Start a **new chat for each prompt**, and paste the prompt exactly as written (⏎ means a new line).",
    "3. Write what the client chose on its **first try**: `pass` (the expected tool), `alt` (a tool in the \"also ok\" list), `fail: tool_name` (another tool) or `fail: none` (no tool). Don't retry to improve the score: a miss is what the gate is for.",
    "4. Prompts whose tool changes data: once you've seen which tool was chosen, **cancel** the confirmation. Prompts with made-up IDs (p08, p22, p25) answer \"not found\": only the choice counts.",
    "",
    "Don't change the lines below the title by hand except the ones marked (fill in).",
    "",
    `Version: ${version}`,
    `Server: ${server}`,
    "Date: (fill in, YYYY-MM-DD)",
    "claude.ai model: (fill in)",
    "ChatGPT model: (fill in)",
    `Prompt set: ${fingerprint}`,
    "",
    "| ID | Who | Prompt | Expected tool | claude.ai | ChatGPT | Notes |",
    "|---|---|---|---|---|---|---|",
    ...rows,
    "",
  ].join("\n");
}

export type SheetRow = { id: string; cells: Record<Client, string> };
export type Sheet = { meta: Record<string, string>; rows: SheetRow[] };

/** Splits a Markdown table row on its unescaped pipes. */
function splitRow(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  const inner = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "\\" && inner[i + 1] === "|") {
      current += "|";
      i++;
    } else if (inner[i] === "|") {
      cells.push(current.trim());
      current = "";
    } else current += inner[i];
  }
  cells.push(current.trim());
  return cells;
}

/** Reads a filled sheet: the "Key: value" lines, and the client cells of each prompt's row. */
export function parseSheet(markdown: string): Sheet {
  const meta: Record<string, string> = {};
  const rows: SheetRow[] = [];
  for (const line of markdown.replaceAll("\r\n", "\n").split("\n")) {
    const field = /^(Version|Server|Date|claude\.ai model|ChatGPT model|Prompt set):\s*(.*)$/.exec(line);
    if (field?.[1]) meta[field[1]] = (field[2] ?? "").trim();
    if (/^\|\s*p\d{2}\s*\|/.test(line)) {
      const cells = splitRow(line);
      rows.push({ id: cells[0] ?? "", cells: { "claude.ai": cells[4] ?? "", ChatGPT: cells[5] ?? "" } });
    }
  }
  return { meta, rows };
}

export type ClientScore = { pass: number; alt: number; fail: number; of: number };
export type SheetScore = { problems: string[]; scores: Record<Client, ClientScore> };

/** Checks a sheet is complete and for this release, and counts each client's verdicts. */
export function scoreSheet(sheet: Sheet, prompts: EvalPrompt[], version: string, fingerprint: string): SheetScore {
  const problems: string[] = [];
  const filledIn = (key: string) => {
    const value = sheet.meta[key];
    if (!value || value.startsWith("(fill in")) problems.push(`"${key}:" isn't filled in.`);
    return value;
  };
  if (sheet.meta.Version !== version) problems.push(`The sheet is for v${sheet.meta.Version ?? "?"}, but this release is v${version}. Make this release's sheet (npm run evals:manual-sheet).`);
  if (sheet.meta["Prompt set"] !== fingerprint) problems.push("evals/prompts.json has changed since this sheet was made. Make a new sheet (npm run evals:manual-sheet -- --force).");
  const date = filledIn("Date");
  if (date && !date.startsWith("(fill in") && !/^\d{4}-\d{2}-\d{2}$/.test(date)) problems.push(`"Date:" should be YYYY-MM-DD, not "${date}".`);
  filledIn("claude.ai model");
  filledIn("ChatGPT model");
  if (!sheet.meta.Server?.includes("staging")) problems.push(`"Server:" should be the staging /mcp URL: the run is against staging, before production.`);

  const expected = prompts.map((p) => p.id).join(",");
  if (sheet.rows.map((r) => r.id).join(",") !== expected) problems.push("The sheet's prompt rows don't match evals/prompts.json (missing, extra or reordered). Make a new sheet.");

  const scores = Object.fromEntries(CLIENTS.map((c) => [c, { pass: 0, alt: 0, fail: 0, of: 0 }])) as Record<Client, ClientScore>;
  for (const row of sheet.rows) {
    for (const client of CLIENTS) {
      const verdict = readVerdict(row.cells[client]);
      if (!verdict) {
        problems.push(`${row.id}, ${client}: "${row.cells[client] || "(empty)"}" isn't pass, alt, fail: tool_name or fail: none.`);
        continue;
      }
      scores[client][verdict]++;
      scores[client].of++;
    }
  }
  return { problems, scores };
}

const BaselineClient = z.strictObject({ pass: z.number().int().min(0), of: z.number().int().min(1) });

/** evals/manual-baseline.json: the first-try passes of a run you reviewed. Null until one is recorded. */
export const ManualBaseline = z.strictObject({
  _about: z.string(),
  /** The release whose sheet this came from. */
  version: z.string().nullable(),
  promptsSha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** How many fewer passes per client still count as no drop: the models' run-to-run noise. */
  allowedDrop: z.number().int().min(0),
  clients: z.strictObject({ "claude.ai": BaselineClient, ChatGPT: BaselineClient }).nullable(),
});
export type ManualBaseline = z.infer<typeof ManualBaseline>;

export type GateResult = { ok: boolean; lines: string[] };

/** Whether a release may go on to production, from its scored sheet and the baseline. */
export function gateManual(score: SheetScore, baseline: ManualBaseline, fingerprint: string): GateResult {
  const blocked = [...score.problems];
  const notes: string[] = [];
  const record = "Record one from a reviewed sheet: npm run evals:manual-baseline (evals/README.md), then commit it.";
  if (!baseline.clients) blocked.push(`There is no baseline yet. ${record}`);
  else if (baseline.promptsSha256 !== fingerprint) blocked.push(`The baseline was recorded with another prompt set. ${record}`);
  else if (score.problems.length === 0) {
    for (const client of CLIENTS) {
      const s = score.scores[client];
      const b = baseline.clients[client];
      const line = `${client}: ${s.pass} of ${s.of} passed on the first try (baseline ${b.pass} of ${b.of}, up to ${baseline.allowedDrop} fewer allowed).`;
      if (s.of !== b.of) blocked.push(`${line} The counts can't be compared.`);
      else if (s.pass < b.pass - baseline.allowedDrop) blocked.push(`${line} That's a drop: compare this sheet with v${baseline.version}'s to see which prompts changed.`);
      else {
        notes.push(line);
        if (s.pass > b.pass) notes.push(`${client}: better than the baseline. If this holds, raise it (npm run evals:manual-baseline).`);
      }
    }
  }
  return blocked.length === 0
    ? { ok: true, lines: ["Release allowed: the hand-typed evals held up against staging.", ...notes] }
    : { ok: false, lines: ["Release blocked:", ...blocked.map((b) => `- ${b}`), ...notes.map((n) => `- ${n}`)] };
}
