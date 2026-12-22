import { readFileSync } from "node:fs";
const root = process.argv[2];
const { parsePromptSet, promptSetFingerprint } = await import(root + "/scripts/eval-score.ts");
const { parseSheet, scoreSheet, readVerdict } = await import(root + "/scripts/manual-score.ts");
const pj = readFileSync(root + "/evals/prompts.json", "utf8");
const sheet = parseSheet(readFileSync(root + "/evals/manual-runs/v1.0.0.md", "utf8"));
const s = scoreSheet(sheet, parsePromptSet(pj), "1.0.0", await promptSetFingerprint(pj));
console.log("META", JSON.stringify(sheet.meta));
console.log("SCORES", JSON.stringify(s.scores));
for (const r of sheet.rows) { const c = r.cells["claude.ai"], g = r.cells.ChatGPT; if (readVerdict(c) !== "pass" || readVerdict(g) !== "pass") console.log(r.id, "| claude.ai:", c || "(empty)", "| ChatGPT:", g || "(empty)"); }
