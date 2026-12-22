import { describe, expect, it } from "vitest";
import baselineJson from "../evals/ci-baseline.json?raw";
import promptsJson from "../evals/prompts.json?raw";
import { type EvalBaseline, EvalBaseline as BaselineSchema, type EvalSummary, gateRelease, promptSetFingerprint } from "../scripts/eval-score";

// Step 18: the release gate (scripts/eval-gate.ts, gateRelease in
// scripts/eval-score.ts). CI runs the evals against staging and this decides
// whether production may follow. No model and no network: the rules only.

const SHA = "a".repeat(64);
const baseline: EvalBaseline = {
  _about: "test",
  model: "claude-sonnet-5-5",
  promptsSha256: SHA,
  runs: 3,
  choice: { pass: 80, of: 90, allowedDrop: 3 },
  live: { pass: 7, of: 8, allowedDrop: 1 },
};
const run = (choice: Record<string, number>, live: Record<string, number>, extra: Partial<EvalSummary> = {}): EvalSummary => ({
  model: "claude-sonnet-5-5",
  server: "https://learn-mcp-step-18-staging.example.workers.dev/mcp",
  promptsSha256: SHA,
  runs: 3,
  partial: false,
  choice,
  live,
  ...extra,
});

describe("the release gate", () => {
  it("lets a release through at the baseline, or within the allowed drop", () => {
    expect(gateRelease(run({ pass: 80, alt: 10 }, { pass: 7, wrong_tool: 1 }), baseline).ok).toBe(true);
    expect(gateRelease(run({ pass: 77, wrong_tool: 13 }, { pass: 6, no_tool: 2 }), baseline).ok).toBe(true);
  });

  it("blocks a drop past the allowance, in either part", () => {
    const choice = gateRelease(run({ pass: 76, wrong_tool: 14 }, { pass: 7, alt: 1 }), baseline);
    expect(choice.ok).toBe(false);
    expect(choice.lines.join("\n")).toMatch(/Choice only: 76 of 90 passed.*That's a drop/);
    expect(gateRelease(run({ pass: 80, alt: 10 }, { pass: 5, no_tool: 3 }), baseline).ok).toBe(false);
  });

  it("blocks a run with failed calls, even with a good score, because errors hide the real one", () => {
    const result = gateRelease(run({ pass: 85, error: 5 }, { pass: 8 }), baseline);
    expect(result.ok).toBe(false);
    expect(result.lines.join("\n")).toMatch(/5 call\(s\) failed/);
  });

  it("blocks a run that can't be compared: another model, run count or prompt set, --only, or a skipped part", () => {
    const good = [{ pass: 80, alt: 10 }, { pass: 7, alt: 1 }] as const;
    for (const extra of [{ model: "claude-haiku-5-5" }, { runs: 1 }, { promptsSha256: "b".repeat(64) }, { partial: true }, { live: null }]) {
      expect(gateRelease(run(...good, extra), baseline).ok, JSON.stringify(extra)).toBe(false);
    }
    // The same counts, but the baseline asked fewer prompts: not comparable.
    expect(gateRelease(run({ pass: 80, alt: 20 }, { pass: 7, alt: 1 }), baseline).ok).toBe(false);
  });

  it("blocks every release until a baseline is recorded", () => {
    const result = gateRelease(run({ pass: 90 }, { pass: 8 }), { ...baseline, choice: null, live: null });
    expect(result.ok).toBe(false);
    expect(result.lines.join("\n")).toMatch(/there is no baseline yet/);
  });

  it("says when a run beats the baseline, so it can be raised", () => {
    const result = gateRelease(run({ pass: 86, alt: 4 }, { pass: 8 }), baseline);
    expect(result.ok).toBe(true);
    expect(result.lines.join("\n")).toMatch(/better than the baseline/);
  });
});

describe("evals/ci-baseline.json", () => {
  it("is well formed and was recorded with today's prompt set (change prompts.json, record a new baseline)", async () => {
    const committed = BaselineSchema.parse(JSON.parse(baselineJson));
    expect(committed.promptsSha256).toBe(await promptSetFingerprint(promptsJson));
  });

  it("has a fingerprint that ignores line endings, so Windows and CI agree", async () => {
    expect(await promptSetFingerprint(promptsJson.replaceAll("\n", "\r\n"))).toBe(await promptSetFingerprint(promptsJson));
  });
});
