import { appendFile, readFile } from "node:fs/promises";
import { EvalBaseline, EvalSummary, gateRelease } from "./eval-score.ts";

// npm run evals:gate -- <summary.json>
//
// Step 18: the release gate. CI runs `npm run evals -- --runs 3 --summary
// evals-summary.json` against staging, then this. It compares the run's
// verdict counts with evals/ci-baseline.json (scripts/eval-score.ts,
// gateRelease, says exactly what blocks a release) and exits with 1 when the
// release must stop, so the production job never starts.
//
// The decision is printed, and written to the job's summary page on GitHub.

const path = process.argv[2];
if (!path) {
  console.error("Usage: npm run evals:gate -- <summary.json> (written by npm run evals)");
  process.exit(1);
}

const summary = EvalSummary.parse(JSON.parse(await readFile(path, "utf8")));
const baseline = EvalBaseline.parse(JSON.parse(await readFile(new URL("../evals/ci-baseline.json", import.meta.url), "utf8")));
const { ok, lines } = gateRelease(summary, baseline);

console.log(lines.join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) {
  await appendFile(process.env.GITHUB_STEP_SUMMARY, `## Eval gate\n\nServer: ${summary.server}. Model: ${summary.model}.\n\n${lines.join("\n\n")}\n`);
}
process.exit(ok ? 0 : 1);
