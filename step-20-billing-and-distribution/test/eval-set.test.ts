import { describe, expect, it } from "vitest";
import promptsJson from "../evals/prompts.json?raw";
import { type ChoiceResult, confusions, datesFor, type EvalPrompt, liveVerdict, mismatches, parsePromptSet, scoreChoice, widgetFromMeta } from "../scripts/eval-score";
import { TOOL_SCOPES } from "../src/auth/scopes";
import { connect } from "./helpers";

// Step 17: the tool-choice eval set (evals/prompts.json) and its scoring
// (scripts/eval-score.ts). `npm run evals` asks a real model, which costs
// money and varies between runs, so it isn't part of npm test. What can be
// checked for free is checked here: that every prompt expects a tool, widget
// and arguments the server really has, that the live run can only reach
// read-only tools, and that the scorer marks choices the way it should.

const prompts = parsePromptSet(promptsJson);

describe("the eval set (evals/prompts.json)", () => {
  it("has 30 prompts from both managers and staff", () => {
    expect(prompts).toHaveLength(30);
    expect(new Set(prompts.map((p) => p.who))).toEqual(new Set(["manager", "staff"]));
  });

  it("expects only tools the server has, with the widget each one really shows", async () => {
    const { tools } = await (await connect()).listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const p of prompts) {
      for (const name of [p.expect.tool, ...(p.also_ok ?? [])].filter((n): n is string => n !== null)) {
        expect(Object.keys(TOOL_SCOPES), `${p.id}: ${name}`).toContain(name);
      }
      const expected = p.expect.tool ? widgetFromMeta(byName.get(p.expect.tool)?._meta) : null;
      expect(p.expect.widget, `${p.id}: widget`).toBe(expected);
    }
  });

  it("expects only argument names the tool's input schema has", async () => {
    const { tools } = await (await connect()).listTools();
    for (const p of prompts) {
      const schema = tools.find((t) => t.name === p.expect.tool)?.inputSchema as { properties?: Record<string, unknown> } | undefined;
      const known = Object.keys(schema?.properties ?? {});
      for (const arg of Object.keys(p.expect.args)) expect(known, `${p.id}: ${arg}`).toContain(arg);
    }
  });

  it("sends only read-only tools to the live run, so it can never change data", async () => {
    const { tools } = await (await connect()).listTools();
    const readOnly = new Set(tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name));
    const live = prompts.filter((p) => p.live);
    expect(live.length).toBeGreaterThanOrEqual(5);
    for (const p of live) {
      for (const name of [p.expect.tool, ...(p.also_ok ?? [])].filter((n): n is string => n !== null)) {
        expect(readOnly.has(name), `${p.id}: ${name} must be read-only`).toBe(true);
      }
    }
  });

  it("tests every tool at least once, as the expected tool or an acceptable alternative", () => {
    const covered = new Set(prompts.flatMap((p) => [p.expect.tool, ...(p.also_ok ?? [])]));
    // Step 20: the billing tools aren't in the set yet. Adding prompts changes
    // the set, and the recorded baselines then need a new (paid) eval run.
    const notYet = new Set(["get_my_plan", "upgrade_plan"]);
    const missing = Object.keys(TOOL_SCOPES).filter((name) => !covered.has(name) && !notYet.has(name));
    expect(missing).toEqual([]);
  });
});

describe("scoring (scripts/eval-score.ts)", () => {
  const dates = datesFor(new Date("2026-12-19T10:00:00Z"));
  const prompt = (over: Partial<EvalPrompt> = {}): EvalPrompt => ({
    id: "p99",
    who: "staff",
    prompt: "Show me Gulshan Mart's orders this year.",
    expect: { tool: "list_orders", args: { customer: { $contains: "gulshan" }, from: "$THIS_YEAR_START" }, widget: "orders-table" },
    why: "test",
    ...over,
  });
  const widgetOf = (tool: string) => (tool === "list_orders" ? "orders-table" : null);

  it("works out the date tokens, including across a new year", () => {
    expect(dates).toMatchObject({ $TODAY: "2026-12-19", $THIS_YEAR_START: "2026-01-01", $LAST_MONTH_START: "2026-11-01", $LAST_MONTH_END: "2026-11-30" });
    expect(datesFor(new Date("2027-01-05T00:00:00Z"))).toMatchObject({ $LAST_MONTH_START: "2026-12-01", $LAST_MONTH_END: "2026-12-31", $LAST_YEAR_START: "2026-01-01" });
    expect(datesFor(new Date("2028-03-10T00:00:00Z")).$LAST_MONTH_END).toBe("2028-02-29"); // a leap year
  });

  it("passes the expected tool with the expected arguments, ignoring case and extra arguments", () => {
    const scored = scoreChoice(prompt(), { tool: "list_orders", args: { customer: "GULSHAN MART", from: "2026-01-01", limit: 20 } }, widgetOf, dates);
    expect(scored).toEqual({ verdict: "pass", problems: [], widget: "orders-table", widgetOk: true });
  });

  it("says which argument is wrong", () => {
    const scored = scoreChoice(prompt(), { tool: "list_orders", args: { customer: "Gulshan Mart", from: "2025-01-01" } }, widgetOf, dates);
    expect(scored.verdict).toBe("bad_args");
    expect(scored.problems).toEqual(['args.from: should be "2026-01-01", got "2025-01-01"']);
  });

  it("tells a wrong tool from an acceptable alternative and from no tool at all", () => {
    expect(scoreChoice(prompt(), { tool: "get_sales_summary", args: {} }, widgetOf, dates).verdict).toBe("wrong_tool");
    expect(scoreChoice(prompt({ also_ok: ["get_sales_summary"] }), { tool: "get_sales_summary", args: {} }, widgetOf, dates).verdict).toBe("alt");
    expect(scoreChoice(prompt(), { tool: null, args: {} }, widgetOf, dates).verdict).toBe("no_tool");
  });

  it("matches lists in any order, and checks left-out, any and one-of arguments", () => {
    const lines = [{ product: { $contains: "basmati" }, quantity: 10 }, { product: { $contains: "canola" }, quantity: 4 }];
    expect(mismatches(lines, [{ product: "Canola Oil 3L", quantity: 4 }, { product: "Basmati Rice 5kg", quantity: 10 }], dates)).toEqual([]);
    expect(mismatches(lines, [{ product: "Canola Oil 3L", quantity: 4 }], dates)).toHaveLength(1);
    expect(mismatches({ run_id: "$ABSENT" }, {}, dates)).toEqual([]);
    expect(mismatches({ run_id: "$ABSENT" }, { run_id: "x" }, dates)).toHaveLength(1);
    expect(mismatches({ question: "$ANY" }, {}, dates)).toEqual(["args.question: missing"]);
    expect(mismatches({ year: { $oneOf: [2025, 2026] } }, { year: 2025 }, dates)).toEqual([]);
  });

  it("scores the live run by the first tool called, and a tool error as a failure", () => {
    const p = prompt({ also_ok: ["get_sales_summary"] });
    expect(liveVerdict(p, ["list_orders", "get_sales_summary"], 0)).toBe("pass");
    expect(liveVerdict(p, ["get_sales_summary"], 0)).toBe("alt");
    expect(liveVerdict(p, ["list_orders"], 1)).toBe("tool_error");
    expect(liveVerdict(p, [], 0)).toBe("no_tool");
  });

  it("collects which tools the model swapped, most often first", () => {
    const result = (id: string, tool: string): ChoiceResult => {
      const p = prompt({ id, also_ok: ["answer_business_question"] });
      const choice = { tool, args: {} };
      return { prompt: p, run: 1, choice, scored: scoreChoice(p, choice, widgetOf, dates) };
    };
    const pairs = confusions([result("p01", "get_sales_summary"), result("p02", "get_sales_summary"), result("p03", "answer_business_question"), result("p04", "list_orders")]);
    expect(pairs.map((p) => [p.chosen, p.count])).toEqual([["get_sales_summary", 2], ["answer_business_question", 1]]);
  });

  it("reads a tool's widget from its _meta, and nothing from anything else", () => {
    expect(widgetFromMeta({ ui: { resourceUri: "ui://stockroom/orders-table.html" } })).toBe("orders-table");
    expect(widgetFromMeta({ ui: { resourceUri: "https://example.com/x.html" } })).toBeNull();
    expect(widgetFromMeta(undefined)).toBeNull();
  });
});
