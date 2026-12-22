import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { parsePromptSet, promptSetFingerprint } from "./eval-score.ts";
import { CLIENTS, gateManual, ManualBaseline, parseSheet, renderSheet, scoreSheet } from "./manual-score.ts";

// The release gate without the Claude API (step 18, zero-cost). The rules are
// in scripts/manual-score.ts; evals/README.md explains the routine.
//
// npm run evals:manual-sheet [-- --force]   makes evals/manual-runs/v<version>.md
// npm run evals:manual-gate                 CI: checks this release's sheet
// npm run evals:manual-baseline [-- --drop 2]  records this release's sheet as the baseline

const root = new URL("../", import.meta.url);
const STAGING_MCP = "https://learn-mcp-step-18-staging.anastoufiq-c.workers.dev/mcp";

const [command, ...rest] = process.argv.slice(2);
const version = (JSON.parse(await readFile(new URL("package.json", root), "utf8")) as { version: string }).version;
const promptsJson = await readFile(new URL("evals/prompts.json", root), "utf8");
const prompts = parsePromptSet(promptsJson);
const fingerprint = await promptSetFingerprint(promptsJson);
const sheetUrl = new URL(`evals/manual-runs/v${version}.md`, root);
const baselineUrl = new URL("evals/manual-baseline.json", root);

async function readSheet() {
  try {
    return parseSheet(await readFile(sheetUrl, "utf8"));
  } catch {
    console.error(`There's no sheet for v${version} (evals/manual-runs/v${version}.md). Make it with npm run evals:manual-sheet, fill it in against staging, and commit it.`);
    process.exit(1);
  }
}

if (command === "sheet") {
  await mkdir(new URL("evals/manual-runs/", root), { recursive: true });
  const exists = await readFile(sheetUrl, "utf8").then(() => true, () => false);
  if (exists && !rest.includes("--force")) {
    console.error(`evals/manual-runs/v${version}.md already exists. Use -- --force to replace it with a blank sheet (its results are lost).`);
    process.exit(1);
  }
  await writeFile(sheetUrl, renderSheet(prompts, version, STAGING_MCP, fingerprint));
  console.log(`Wrote evals/manual-runs/v${version}.md: ${prompts.length} prompts. Fill in the two client columns against staging, then commit it.`);
} else if (command === "gate") {
  const score = scoreSheet(await readSheet(), prompts, version, fingerprint);
  const baseline = ManualBaseline.parse(JSON.parse(await readFile(baselineUrl, "utf8")));
  const { ok, lines } = gateManual(score, baseline, fingerprint);
  console.log(lines.join("\n"));
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `## Eval gate (by hand, v${version})\n\n${lines.join("\n\n")}\n`);
  }
  process.exit(ok ? 0 : 1);
} else if (command === "baseline") {
  const score = scoreSheet(await readSheet(), prompts, version, fingerprint);
  if (score.problems.length > 0) {
    console.error(["The sheet isn't finished, so it can't be the baseline:", ...score.problems.map((p) => `- ${p}`)].join("\n"));
    process.exit(1);
  }
  const current = ManualBaseline.parse(JSON.parse(await readFile(baselineUrl, "utf8")));
  const at = rest.indexOf("--drop");
  const allowedDrop = at === -1 ? current.allowedDrop : Number(rest[at + 1]);
  if (!Number.isInteger(allowedDrop) || allowedDrop < 0) throw new Error("--drop takes a whole number, 0 or more.");
  const clients = Object.fromEntries(CLIENTS.map((c) => [c, { pass: score.scores[c].pass, of: score.scores[c].of }])) as NonNullable<ManualBaseline["clients"]>;
  for (const c of CLIENTS) {
    const before = current.clients?.[c];
    if (before && before.of === clients[c].of && clients[c].pass < before.pass) {
      console.warn(`Note: ${c} goes down from ${before.pass} to ${clients[c].pass}. Only commit this if you mean to accept the lower score, and say why in NOTES.md.`);
    }
  }
  const next: ManualBaseline = { _about: current._about, version, promptsSha256: fingerprint, allowedDrop, clients };
  await writeFile(baselineUrl, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`Wrote evals/manual-baseline.json from v${version}: claude.ai ${clients["claude.ai"].pass} of ${clients["claude.ai"].of}, ChatGPT ${clients.ChatGPT.pass} of ${clients.ChatGPT.of}, up to ${allowedDrop} fewer allowed. Review it, then commit it.`);
} else {
  console.error("Usage: node scripts/manual-evals.ts sheet [--force] | gate | baseline [--drop N]");
  process.exit(1);
}
