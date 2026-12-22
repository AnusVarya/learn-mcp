import { mkdir, readFile, writeFile } from "node:fs/promises";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  type Choice,
  type ChoiceResult,
  choiceTable,
  confusions,
  countVerdicts,
  datesFor,
  type EvalSummary,
  type EvalPrompt,
  type LiveResult,
  liveTable,
  liveVerdict,
  parsePromptSet,
  promptSetFingerprint,
  scoreChoice,
  tally,
  widgetFromMeta,
} from "./eval-score.ts";

// npm run evals [-- --choice-only | --live-only] [--runs 3] [--only p01,p02] [--summary file.json]
//
// Two evals of the server's tools against evals/prompts.json, with a real
// model (book: evals, chapter 17):
//
// 1. Choice only. Reads the tool definitions from your deployed server's
//    tools/list, sends each prompt to the Claude API with them, and checks
//    which tool and arguments the model chooses. Nothing runs: the model's
//    tool call is read and thrown away, so write tools are safe to include.
//
// 2. Live, read-only. The prompts marked "live" go to the Claude API with your
//    server attached through the MCP connector, which really calls the tools.
//    Only tools marked readOnlyHint are enabled in the connector, so the
//    model can't call a write tool even if it tries. The connector returns no
//    widgets: check those in the manual pass (evals/manual-pass.md).
//
// It writes a results table to evals/results/<date and time>.md (prompts,
// tool names and verdicts only: never the data the tools returned) and
// prints it. The model's choices vary from run to run, so read the results as
// a score to track, not as pass or fail; --runs 3 repeats the choice-only part
// to show how stable each choice is.
//
// Step 18: it also writes the verdict counts as JSON next to the table (and to
// --summary's file, for CI). scripts/eval-gate.ts compares those counts with
// evals/ci-baseline.json before a production release.
//
// Needs, in .env (or .dev.vars):
//   ANTHROPIC_API_KEY   a Claude API key. Each run costs a little: the tool
//                       definitions are sent with every prompt, cached after
//                       the first. The token counts are printed at the end.
//   EVALS_SERVER_URL    your deployed server's /mcp URL, for example
//                       https://learn-mcp-step-18.<you>.workers.dev/mcp
//   EVALS_MCP_TOKEN     an access token for that server (one hour), from the
//                       MCP Inspector's Quick OAuth Flow (evals/README.md).
//   EVALS_MODEL         optional; the model to test with (default below).

const MODEL = process.env.EVALS_MODEL || "claude-sonnet-5-5";
const API = "https://api.anthropic.com/v1/messages";
const MCP_BETA = "mcp-client-2026-11-21"; // the current MCP connector beta header
const SERVER_NAME = "stockroom";

type ServerTool = {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  _meta?: Record<string, unknown>;
};
type Usage = { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
type ContentBlock = { type: string; name?: string; input?: Record<string, unknown>; is_error?: boolean; text?: string };
type ApiAnswer = { content: ContentBlock[]; stop_reason?: string; usage?: Usage };

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing ${name}. Put it in .env (see evals/README.md).`);
    process.exit(1);
  }
  return value;
}

function options(argv: string[]) {
  const value = (flag: string) => {
    const at = argv.indexOf(flag);
    return at === -1 ? undefined : argv[at + 1];
  };
  const runs = Number(value("--runs") ?? 1);
  if (!Number.isInteger(runs) || runs < 1 || runs > 5) throw new Error("--runs takes a whole number from 1 to 5");
  return {
    choice: !argv.includes("--live-only"),
    live: !argv.includes("--choice-only"),
    runs,
    only: value("--only")?.split(",").map((id) => id.trim()),
    summary: value("--summary"),
  };
}

/** The scopes an access token carries, read from its payload (not verified: only to warn). */
function tokenScopes(token: string): string[] {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { scope?: string; exp?: number };
    if (typeof payload.exp === "number" && payload.exp * 1000 < Date.now()) {
      console.error("EVALS_MCP_TOKEN has expired (tokens last an hour). Get a new one with the MCP Inspector (evals/README.md).");
      process.exit(1);
    }
    return payload.scope?.split(" ") ?? [];
  } catch {
    return [];
  }
}

/** Every tool the deployed server lists, read the way a client does: over MCP, with the token. */
async function listServerTools(url: string, token: string): Promise<ServerTool[]> {
  const withToken = (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${token}`);
    return fetch(input, { ...init, headers });
  };
  const client = new Client({ name: "stockroom-evals", version: "0.1.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { fetch: withToken }));
  const tools: ServerTool[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : {});
    tools.push(...(page.tools as ServerTool[]));
    cursor = page.nextCursor;
  } while (cursor);
  await client.close();
  return tools;
}

/** One Messages API call, retried a few times when the API is busy. */
async function claude(apiKey: string, body: Record<string, unknown>, beta?: string): Promise<ApiAnswer> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(API, {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
        ...(beta ? { "anthropic-beta": beta } : {}),
      },
      body: JSON.stringify(body),
    });
    if (response.ok) return (await response.json()) as ApiAnswer;
    const busy = response.status === 429 || response.status === 529 || response.status >= 500;
    if (!busy || attempt === 4) throw new Error(`Claude API ${response.status}: ${(await response.text()).slice(0, 300)}`);
    const wait = Number(response.headers.get("retry-after")) || 2 ** attempt * 2;
    await new Promise((resolve) => setTimeout(resolve, wait * 1000));
  }
}

/** The context a client gives the model: today's date, and who is asking. Nothing that hints at a tool. */
function system(prompt: EvalPrompt, today: string): string {
  const who =
    prompt.who === "manager" ? "a sales manager, an admin of their company" : "a member of the sales staff";
  return `Today is ${today} (UTC). The user is ${who} at a distributor in Pakistan that uses Stockroom.`;
}

const total: Required<Usage> = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
function count(usage: Usage | undefined) {
  for (const key of Object.keys(total) as Array<keyof Usage>) total[key] += usage?.[key] ?? 0;
}

async function main() {
  const opts = options(process.argv.slice(2));
  const apiKey = required("ANTHROPIC_API_KEY");
  const url = required("EVALS_SERVER_URL");
  const token = required("EVALS_MCP_TOKEN");
  if (!url.startsWith("https://") || !url.endsWith("/mcp")) throw new Error("EVALS_SERVER_URL must be your server's https://…/mcp URL");

  const promptsJson = await readFile(new URL("../evals/prompts.json", import.meta.url), "utf8");
  const all = parsePromptSet(promptsJson);
  const prompts = opts.only ? all.filter((p) => opts.only?.includes(p.id)) : all;
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const dates = datesFor(now);

  const tools = await listServerTools(url, token);
  const widgets = new Map(tools.map((t) => [t.name, widgetFromMeta(t._meta)]));
  const widgetOf = (name: string) => widgets.get(name) ?? null;
  console.log(`${tools.length} tools from ${url}; model ${MODEL}.`);

  // The API's form of each tool, as a client would send it. cache_control on
  // the last one caches every definition, so later prompts cost far less.
  const apiTools = tools.map((t, i) => {
    const { $schema: _ignored, ...schema } = t.inputSchema;
    return {
      name: t.name,
      description: t.description ?? "",
      input_schema: schema,
      ...(i === tools.length - 1 ? { cache_control: { type: "ephemeral" } } : {}),
    };
  });

  const sections: string[] = [`# Tool evals, ${now.toISOString().slice(0, 16).replace("T", " ")} UTC`, "", `Server: ${url}. Model: ${MODEL}. ${tools.length} tools.`];

  // 1. Choice only.
  const choiceResults: ChoiceResult[] = [];
  if (opts.choice) {
    for (let run = 1; run <= opts.runs; run++) {
      for (const prompt of prompts) {
        try {
          const answer = await claude(apiKey, {
            model: MODEL,
            max_tokens: 1024,
            system: system(prompt, today),
            tools: apiTools,
            messages: [{ role: "user", content: prompt.prompt }],
          });
          count(answer.usage);
          const call = answer.content.find((block) => block.type === "tool_use");
          const choice: Choice = { tool: call?.name ?? null, args: call?.input ?? {} };
          choiceResults.push({ prompt, run, choice, scored: scoreChoice(prompt, choice, widgetOf, dates) });
        } catch (error) {
          choiceResults.push({ prompt, run, choice: null, scored: null, error: String(error) });
        }
        process.stdout.write(".");
      }
    }
    process.stdout.write("\n");
    const pairs = confusions(choiceResults);
    sections.push(
      "",
      "## 1. Choice only",
      "",
      `**${tally(choiceResults.map((r) => (r.error ? "error" : (r.scored?.verdict ?? "error"))))}**${opts.runs > 1 ? `, over ${opts.runs} runs` : ""}.`,
      "",
      choiceTable(choiceResults),
      "",
      "### Tools the model swapped",
      "",
      pairs.length === 0
        ? "None: every choice was the expected tool."
        : ["| Expected | Chosen instead | Times | Prompts |", "|---|---|---|---|", ...pairs.map((p) => `| ${p.expected} | ${p.chosen} | ${p.count} | ${p.prompts.join(", ")} |`)].join("\n"),
    );
    const errors = choiceResults.filter((r) => r.error);
    if (errors.length > 0) sections.push("", "Errors:", ...errors.map((r) => `- ${r.prompt.id}: ${r.error}`));
  }

  // 2. Live, read-only, through the MCP connector.
  const liveResults: LiveResult[] = [];
  if (opts.live) {
    const readOnly = tools.filter((t) => t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint !== true).map((t) => t.name);
    const writeScopes = tokenScopes(token).filter((s) => s === "stockroom:write" || s === "stockroom:admin");
    if (writeScopes.length > 0) {
      console.warn(`Note: the token carries ${writeScopes.join(" and ")}. Only read-only tools are enabled in the connector, so no write tool can run.`);
    }
    for (const prompt of prompts.filter((p) => p.live)) {
      try {
        const answer = await claude(
          apiKey,
          {
            model: MODEL,
            max_tokens: 2048,
            system: system(prompt, today),
            messages: [{ role: "user", content: prompt.prompt }],
            mcp_servers: [{ type: "url", url, name: SERVER_NAME, authorization_token: token }],
            // An allowlist: every tool off, then only the read-only ones on.
            tools: [
              {
                type: "mcp_toolset",
                mcp_server_name: SERVER_NAME,
                default_config: { enabled: false },
                configs: Object.fromEntries(readOnly.map((name) => [name, { enabled: true }])),
              },
            ],
          },
          MCP_BETA,
        );
        count(answer.usage);
        const called = answer.content.filter((b) => b.type === "mcp_tool_use").map((b) => b.name ?? "?");
        const toolErrors = answer.content.filter((b) => b.type === "mcp_tool_result" && b.is_error === true).length;
        const verdict = liveVerdict(prompt, called, toolErrors);
        const answered = answer.content.some((b) => b.type === "text" && (b.text ?? "").trim().length > 0);
        liveResults.push({ prompt, called, toolErrors, verdict, note: `${answered ? "answered" : "no answer text"}; stop: ${answer.stop_reason ?? "?"}` });
      } catch (error) {
        liveResults.push({ prompt, called: [], toolErrors: 0, verdict: "error", note: String(error) });
      }
      process.stdout.write(".");
    }
    process.stdout.write("\n");
    sections.push(
      "",
      "## 2. Live, read-only (MCP connector)",
      "",
      `**${tally(liveResults.map((r) => r.verdict))}**. Only these tools were enabled: ${readOnly.join(", ")}. Widgets aren't returned through the connector: see evals/manual-pass.md.`,
      "",
      liveTable(liveResults),
    );
  }

  sections.push(
    "",
    "## Tokens",
    "",
    `Input ${total.input_tokens}, cached reads ${total.cache_read_input_tokens}, cache writes ${total.cache_creation_input_tokens}, output ${total.output_tokens}. Multiply by the model's prices (https://claude.com/pricing) for the cost of this run.`,
    "",
  );

  const report = sections.join("\n");
  await mkdir(new URL("../evals/results/", import.meta.url), { recursive: true });
  const stem = now.toISOString().slice(0, 16).replace(/[:T]/g, "-");
  const file = new URL(`../evals/results/${stem}.md`, import.meta.url);
  await writeFile(file, report);
  console.log(`\n${report}\nWritten to ${file.pathname}`);

  // Step 18: the counts the release gate reads. Verdicts only, like the table.
  const summary: EvalSummary = {
    model: MODEL,
    server: url,
    promptsSha256: await promptSetFingerprint(promptsJson),
    runs: opts.runs,
    partial: opts.only !== undefined,
    choice: opts.choice ? countVerdicts(choiceResults.map((r) => (r.error ? "error" : (r.scored?.verdict ?? "error")))) : null,
    live: opts.live ? countVerdicts(liveResults.map((r) => r.verdict)) : null,
  };
  const json = `${JSON.stringify(summary, null, 2)}\n`;
  const summaryFile = new URL(`../evals/results/${stem}.json`, import.meta.url);
  await writeFile(summaryFile, json);
  if (opts.summary) await writeFile(opts.summary, json);
  console.log(`Counts for the release gate: ${opts.summary ?? summaryFile.pathname}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
