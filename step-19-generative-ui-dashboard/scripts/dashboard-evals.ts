import { mkdir, readFile, writeFile } from "node:fs/promises";
import { CLIENTS, parseDashboardSet, renderDashboardSheet, scoreDashboardSheet } from "./dashboard-score.ts";

// npm run evals:dashboard-sheet [-- --force]   makes evals/dashboard-run.md
// npm run evals:dashboard-score                counts what you've filled in

const root = new URL("../", import.meta.url);
const SERVER_MCP = "https://learn-mcp-step-19.anastoufiq-c.workers.dev/mcp";
const sheetUrl = new URL("evals/dashboard-run.md", root);
const prompts = parseDashboardSet(await readFile(new URL("evals/dashboard-prompts.json", root), "utf8"));
const [command, ...rest] = process.argv.slice(2);

if (command === "sheet") {
  const exists = await readFile(sheetUrl, "utf8").then(() => true, () => false);
  if (exists && !rest.includes("--force")) {
    console.error("evals/dashboard-run.md already exists. Use -- --force to replace it with a blank sheet (its results are lost).");
    process.exit(1);
  }
  await mkdir(new URL("evals/", root), { recursive: true });
  await writeFile(sheetUrl, renderDashboardSheet(prompts, SERVER_MCP));
  console.log(`Wrote evals/dashboard-run.md: ${prompts.length} prompts.`);
} else if (command === "score") {
  const { problems, clients, total } = scoreDashboardSheet(await readFile(sheetUrl, "utf8"), prompts);
  for (const client of CLIENTS) {
    const { done, counts, misses } = clients[client];
    console.log(`${client}: ${counts.pass} pass, ${counts.alt} alt, ${misses.length} miss, ${total - done} not run`);
    for (const miss of misses) console.log(`  ${miss}`);
  }
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    process.exit(1);
  }
} else {
  console.error("Usage: node scripts/dashboard-evals.ts sheet [--force] | score");
  process.exit(1);
}
