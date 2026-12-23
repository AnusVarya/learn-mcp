import { readFile, writeFile } from "node:fs/promises";
import { EvalBaseline, EvalSummary } from "./eval-score.ts";

// npm run evals:baseline -- <summary.json> [--choice-drop 3] [--live-drop 1]
//
// Step 18: records a run you've reviewed as evals/ci-baseline.json, the
// scores the release gate (scripts/eval-gate.ts) holds every later run to.
// Review the run's results table first (evals/results/<date>-<time>.md, beside
// the summary): the baseline should be a run you'd be happy to ship.
//
// It refuses a run that used --only or had errors. The allowed drops default
// to the baseline's current ones (3 choice results and 1 live result the first
// time). Then review the change in GitHub Desktop and commit it. Never lower a
// baseline just to let a change through; raise it when the score improves.

const args = process.argv.slice(2);
const path = args.find((a) => !a.startsWith("--") && !/^\d+$/.test(a));
const flag = (name: string) => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : Number(args[at + 1]);
};
if (!path) {
  console.error("Usage: npm run evals:baseline -- <summary.json> [--choice-drop 3] [--live-drop 1]");
  process.exit(1);
}

const summary = EvalSummary.parse(JSON.parse(await readFile(path, "utf8")));
const file = new URL("../evals/ci-baseline.json", import.meta.url);
const current = EvalBaseline.parse(JSON.parse(await readFile(file, "utf8")));

if (summary.partial) throw new Error("That run used --only. Record a run of every prompt.");
if (!summary.choice || !summary.live) throw new Error("That run skipped a part (--choice-only or --live-only). Record a run of both.");

function part(counts: Record<string, number>, allowedDrop: number) {
  const errors = counts.error ?? 0;
  if (errors > 0) throw new Error(`That run had ${errors} failed call(s). Run the evals again and record a clean run.`);
  if (!Number.isInteger(allowedDrop) || allowedDrop < 0) throw new Error("An allowed drop is a whole number, 0 or more.");
  return { pass: counts.pass ?? 0, of: Object.values(counts).reduce((a, b) => a + b, 0), allowedDrop };
}

const next: EvalBaseline = {
  _about: current._about,
  model: summary.model,
  promptsSha256: summary.promptsSha256,
  runs: summary.runs,
  choice: part(summary.choice, flag("--choice-drop") ?? current.choice?.allowedDrop ?? 3),
  live: part(summary.live, flag("--live-drop") ?? current.live?.allowedDrop ?? 1),
};
for (const [label, before, after] of [
  ["choice", current.choice, next.choice],
  ["live", current.live, next.live],
] as const) {
  if (before && after && before.of === after.of && after.pass < before.pass) {
    console.warn(`Note: ${label} passes go down from ${before.pass} to ${after.pass}. Only commit this if you mean to accept the lower score, and say why in NOTES.md.`);
  }
}
await writeFile(file, `${JSON.stringify(next, null, 2)}\n`);
console.log(`Wrote evals/ci-baseline.json: choice ${next.choice?.pass} of ${next.choice?.of}, live ${next.live?.pass} of ${next.live?.of}, model ${next.model}, ${next.runs} run(s). Review it, then commit it.`);
