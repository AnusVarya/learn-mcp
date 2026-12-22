import { describe, expect, it } from "vitest";
import baselineJson from "../evals/manual-baseline.json?raw";
import promptsJson from "../evals/prompts.json?raw";
import { parsePromptSet, promptSetFingerprint } from "../scripts/eval-score";
import { gateManual, type ManualBaseline, ManualBaseline as BaselineSchema, parseSheet, readVerdict, renderSheet, scoreSheet } from "../scripts/manual-score";

// Step 18, zero-cost: the release gate reads a sheet of the 30 eval prompts
// typed by hand into claude.ai and ChatGPT against staging
// (scripts/manual-score.ts). No model and no network: the rules only.

const prompts = parsePromptSet(promptsJson);
const SERVER = "https://learn-mcp-step-18-staging.example.workers.dev/mcp";

/** A filled sheet: every cell `verdict`, except the given cells. */
async function filled(verdict: string, overrides: Record<string, string> = {}, meta: Record<string, string> = {}) {
  const fingerprint = await promptSetFingerprint(promptsJson);
  let md = renderSheet(prompts, "1.0.0", SERVER, fingerprint)
    .replace("Date: (fill in, YYYY-MM-DD)", meta.Date ?? "Date: 2026-12-21")
    .replace("claude.ai model: (fill in)", "claude.ai model: Claude Sonnet 5.5")
    .replace("ChatGPT model: (fill in)", "ChatGPT model: GPT-6");
  md = md
    .split("\n")
    .map((line) => {
      const id = /^\| (p\d{2}) \|/.exec(line)?.[1];
      if (!id) return line;
      const claude = overrides[`${id}:claude.ai`] ?? verdict;
      const chatgpt = overrides[`${id}:ChatGPT`] ?? verdict;
      return line.replace(/\|  \|  \|  \|$/, `| ${claude} | ${chatgpt} |  |`);
    })
    .join("\n");
  return { md, fingerprint };
}

const baseline = (fingerprint: string, pass = 28): ManualBaseline => ({
  _about: "test",
  version: "0.9.0",
  promptsSha256: fingerprint,
  allowedDrop: 2,
  clients: { "claude.ai": { pass, of: 30 }, ChatGPT: { pass, of: 30 } },
});

describe("reading a cell", () => {
  it("takes pass, alt, fail: tool_name and fail: none, with or without backticks", () => {
    expect(readVerdict("pass")).toBe("pass");
    expect(readVerdict(" ALT ")).toBe("alt");
    expect(readVerdict("fail: `list_orders`")).toBe("fail");
    expect(readVerdict("fail: none")).toBe("fail");
    for (const bad of ["", "ok", "fail", "fail: List Orders", "✅"]) expect(readVerdict(bad), bad).toBeNull();
  });
});

describe("a release's sheet", () => {
  it("lists every eval prompt, in order, with prompts that keep their pipes and new lines", async () => {
    const { md } = await filled("pass");
    const sheet = parseSheet(md);
    expect(sheet.rows.map((r) => r.id)).toEqual(prompts.map((p) => p.id));
    expect(sheet.meta.Version).toBe("1.0.0");
  });

  it("passes the gate when every cell is filled and no client dropped", async () => {
    const { md, fingerprint } = await filled("pass", { "p03:ChatGPT": "alt", "p05:claude.ai": "fail: none" });
    const score = scoreSheet(parseSheet(md), prompts, "1.0.0", fingerprint);
    expect(score.problems).toEqual([]);
    expect(score.scores["claude.ai"]).toEqual({ pass: 29, alt: 0, fail: 1, of: 30 });
    expect(score.scores.ChatGPT).toEqual({ pass: 29, alt: 1, fail: 0, of: 30 });
    expect(gateManual(score, baseline(fingerprint), fingerprint).ok).toBe(true);
  });

  it("blocks a drop past the allowance in either client", async () => {
    const misses = Object.fromEntries(["p01", "p02", "p03"].map((id) => [`${id}:ChatGPT`, "fail: none"]));
    const { md, fingerprint } = await filled("pass", misses);
    const result = gateManual(scoreSheet(parseSheet(md), prompts, "1.0.0", fingerprint), baseline(fingerprint, 30), fingerprint);
    expect(result.ok).toBe(false);
    expect(result.lines.join("\n")).toMatch(/ChatGPT: 27 of 30 .*That's a drop/);
  });

  it("blocks an unfinished sheet, another version's sheet, or an old prompt set", async () => {
    const { md, fingerprint } = await filled("pass", { "p17:claude.ai": "" });
    const gate = (text: string, version = "1.0.0", fp = fingerprint) => gateManual(scoreSheet(parseSheet(text), prompts, version, fp), baseline(fingerprint), fingerprint);
    expect(gate(md).lines.join("\n")).toMatch(/p17, claude\.ai: "\(empty\)"/);
    const complete = (await filled("pass")).md;
    expect(gate(complete, "1.0.1").ok).toBe(false);
    expect(gate(complete, "1.0.0", "f".repeat(64)).ok).toBe(false);
    expect(gate(complete.replace("Date: 2026-12-21", "Date: (fill in, YYYY-MM-DD)")).ok).toBe(false);
    expect(gate(complete.replace(SERVER, "https://learn-mcp-step-18.example.workers.dev/mcp")).ok).toBe(false);
  });

  it("blocks every release until a baseline is recorded", async () => {
    const { md, fingerprint } = await filled("pass");
    const result = gateManual(scoreSheet(parseSheet(md), prompts, "1.0.0", fingerprint), { ...baseline(fingerprint), clients: null }, fingerprint);
    expect(result.ok).toBe(false);
    expect(result.lines.join("\n")).toMatch(/no baseline yet/);
  });
});

describe("evals/manual-baseline.json", () => {
  it("is well formed and was recorded with today's prompt set", async () => {
    const committed = BaselineSchema.parse(JSON.parse(baselineJson));
    expect(committed.promptsSha256).toBe(await promptSetFingerprint(promptsJson));
  });
});
