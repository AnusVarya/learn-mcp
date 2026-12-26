import { describe, expect, it } from "vitest";
import setJson from "../evals/dashboard-prompts.json?raw";
import { parseDashboardSet, readResult, renderDashboardSheet, scoreDashboardSheet } from "../scripts/dashboard-score";
import { widgetFromMeta } from "../scripts/eval-score";
import { connect } from "./helpers";

// Step 19: what can be checked about the dashboard evaluation without a model.
// Every expected tool, widget and panel must be something the server has.

const prompts = parseDashboardSet(setJson);

/** "chart:city" as the panel show_dashboard takes. */
function panel(name: string) {
  const [type, option] = name.split(":");
  const key = { kpi: "metric", chart: "group_by", table: "rows" }[type!];
  return key ? { type, [key]: option } : { type };
}

describe("evals/dashboard-prompts.json", () => {
  it("has 20 prompts with their own IDs", () => {
    expect(prompts).toHaveLength(20);
    expect(new Set(prompts.map((p) => p.id)).size).toBe(20);
  });

  it("expects only tools the server has, with the widget each one really shows", async () => {
    const { tools } = await (await connect()).listTools();
    for (const p of prompts) {
      for (const name of [p.tool, ...(p.also_ok ?? [])]) expect(tools.map((t) => t.name), p.id).toContain(name);
      expect(widgetFromMeta(tools.find((t) => t.name === p.tool)?._meta), p.id).toBe(p.widget);
    }
  });

  it("asks only for panels show_dashboard accepts", async () => {
    const client = await connect();
    for (const p of prompts.filter((p) => p.panels)) {
      const result = await client.callTool({ name: "show_dashboard", arguments: { panels: p.panels!.map(panel) } });
      expect(result.isError, p.id).toBeFalsy();
    }
  });
});

describe("the sheet", () => {
  const blank = renderDashboardSheet(prompts, "https://example.test/mcp");
  const fill = (id: string, claude: string, chatgpt: string) =>
    blank.replace(new RegExp(`^(\\| ${id} \\|(?:[^|]*\\|){4})  \\|  \\|`, "m"), `$1 ${claude} | ${chatgpt} |`);

  it("starts with nothing run", () => {
    const { problems, clients } = scoreDashboardSheet(blank, prompts);
    expect(problems).toEqual([]);
    expect([clients.Claude.done, clients.ChatGPT.done]).toEqual([0, 0]);
  });

  it("counts results and lists the misses", () => {
    const { clients } = scoreDashboardSheet(fill("d01", "pass", "tool: get_sales_summary"), prompts);
    expect(clients.Claude.counts.pass).toBe(1);
    expect(clients.ChatGPT.misses).toEqual(["d01 tool: get_sales_summary"]);
  });

  it("refuses a result it doesn't know", () => {
    expect(readResult("tool")).toBeNull();
    expect(readResult("ok")).toBeNull();
    expect(scoreDashboardSheet(fill("d02", "ok", ""), prompts).problems).toHaveLength(1);
  });
});
