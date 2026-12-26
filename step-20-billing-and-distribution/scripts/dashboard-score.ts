import * as z from "zod";

// Step 19: the dashboard evaluation (evals/dashboard-prompts.json). A person
// types each prompt into Claude and ChatGPT and writes what happened in a
// sheet. These are the pure parts: the set, the blank sheet and the score.
// test/dashboard-evals.test.ts checks them.

export const CLIENTS = ["Claude", "ChatGPT"] as const;
type Client = (typeof CLIENTS)[number];

const Prompt = z.strictObject({
  id: z.string().regex(/^d\d{2}$/),
  prompt: z.string().min(1),
  tool: z.string(),
  widget: z.string().nullable(),
  panels: z.array(z.string()).optional(),
  also_ok: z.array(z.string()).optional(),
  note: z.string().optional(),
});
export type DashboardPrompt = z.infer<typeof Prompt>;

export function parseDashboardSet(json: string): DashboardPrompt[] {
  return z.strictObject({ _about: z.string(), prompts: z.array(Prompt) }).parse(JSON.parse(json)).prompts;
}

/** What a cell may say, and what each means. */
export const RESULTS = {
  pass: "expected tool, widget shown, needed panels there",
  alt: "a tool in the 'also ok' list",
  tool: "another tool (write 'tool: list_orders')",
  none: "no tool at all",
  widget: "right tool, but the widget didn't appear or showed an error",
  panels: "right tool and widget, but a needed panel is missing",
} as const;
export type Result = keyof typeof RESULTS;

export function readResult(cell: string): Result | null {
  const text = cell.replaceAll("`", "").trim().toLowerCase();
  if (/^tool:\s*[a-z][a-z0-9_]*$/.test(text)) return "tool";
  return text !== "tool" && Object.hasOwn(RESULTS, text) ? (text as Result) : null;
}

export function renderDashboardSheet(prompts: DashboardPrompt[], server: string): string {
  const code = (name: string) => `\`${name}\``;
  const rows = prompts.map((p) => {
    const tool = code(p.tool) + (p.also_ok?.length ? ` (also ok: ${p.also_ok.map(code).join(", ")})` : "");
    return `| ${p.id} | ${p.prompt} | ${tool} | ${p.widget ?? "none"} | ${p.panels?.join(", ") ?? "—"} |  |  | ${p.note ?? ""} |`;
  });
  return [
    "# Dashboard evaluation",
    "",
    "One new chat per prompt. Paste the prompt exactly, record the first try, and don't retry to improve it. Write one of these in the Claude and ChatGPT columns:",
    "",
    ...Object.entries(RESULTS).map(([result, meaning]) => `- \`${result}\`: ${meaning}`),
    "",
    `Server: ${server}`,
    "Date: (fill in)",
    "Claude model: (fill in)",
    "ChatGPT model: (fill in)",
    "",
    "| ID | Prompt | Expected tool | Widget | Panels needed | Claude | ChatGPT | Notes |",
    "|---|---|---|---|---|---|---|---|",
    ...rows,
    "",
  ].join("\n");
}

export type ClientSummary = { done: number; counts: Record<Result, number>; misses: string[] };

/** Counts what has been filled in so far; a blank cell is "not run", anything unreadable is a problem. */
export function scoreDashboardSheet(markdown: string, prompts: DashboardPrompt[]) {
  const problems: string[] = [];
  const clients = Object.fromEntries(
    CLIENTS.map((c) => [c, { done: 0, counts: Object.fromEntries(Object.keys(RESULTS).map((r) => [r, 0])), misses: [] }]),
  ) as unknown as Record<Client, ClientSummary>;
  for (const { id } of prompts) {
    const line = markdown.split(/\r?\n/).find((l) => l.startsWith(`| ${id} |`));
    if (!line) {
      problems.push(`${id} is missing from the sheet.`);
      continue;
    }
    // Cells: id, prompt, tool, widget, panels, Claude, ChatGPT, notes.
    const cells = line.split("|").slice(1).map((c) => c.trim());
    CLIENTS.forEach((client, i) => {
      const cell = cells[5 + i] ?? "";
      if (cell === "") return;
      const result = readResult(cell);
      if (!result) {
        problems.push(`${id}, ${client}: "${cell}" isn't one of ${Object.keys(RESULTS).join(", ")}.`);
        return;
      }
      const summary = clients[client];
      summary.done++;
      summary.counts[result]++;
      if (result !== "pass" && result !== "alt") summary.misses.push(`${id} ${cell.replaceAll("`", "")}`);
    });
  }
  return { problems, clients, total: prompts.length };
}
