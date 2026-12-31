import { ProtocolError } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inSpan } from "../src/observability/spans";
import { clientHost, errorTypeOfResult, errorTypeOfThrown, type ToolCallLine } from "../src/observability/tool-log";
import { toolError } from "../src/tools/errors";
import { connect, TEST_TENANT, tenant } from "./helpers";

// Step 17: the structured log line every tool call writes
// (src/observability/tool-log.ts), and the span helper
// (src/observability/spans.ts). OBSERVABILITY.md says how to use both.

/** Every "tool.call" line written while `work` runs, from all three console levels. */
async function toolCallLines(work: () => Promise<unknown>): Promise<{ lines: ToolCallLine[]; everything: string }> {
  const spies = (["log", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
  await work();
  const calls = spies.flatMap((spy) => spy.mock.calls.map((args) => args[0]));
  const lines = calls.filter((first): first is ToolCallLine => typeof first === "object" && first !== null && (first as { event?: unknown }).event === "tool.call");
  return { lines, everything: JSON.stringify(spies.map((spy) => spy.mock.calls)) };
}

afterEach(() => vi.restoreAllMocks());

describe("the tool-call log line", () => {
  it("is written once per call, with the tool, who, which app, how long and how it ended", async () => {
    const client = await connect(TEST_TENANT);
    const { lines } = await toolCallLines(() => client.callTool({ name: "list_my_companies", arguments: {} }));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      event: "tool.call",
      tool: "list_my_companies",
      org_id: TEST_TENANT.orgId,
      user_id: TEST_TENANT.userId,
      client: "claude.ai",
      result: "ok",
      error_type: null,
    });
    expect(lines[0]!.request_id).toEqual(expect.any(String));
    expect(lines[0]!.duration_ms).toBeGreaterThanOrEqual(0);
  });

  it("names the kind of error, and never logs an argument's value", async () => {
    const member = tenant(`obs-${crypto.randomUUID().slice(0, 8)}`, `obs-co-${crypto.randomUUID().slice(0, 8)}`, "member");
    const client = await connect(member);
    const email = "sana.private@margallamart.pk";
    const { lines, everything } = await toolCallLines(() => client.callTool({ name: "invite_member", arguments: { email, role: "admin" } }));
    expect(lines).toEqual([expect.objectContaining({ tool: "invite_member", result: "error", error_type: "forbidden" })]);
    // Not in the tool-call line, nor in any other line the call wrote.
    expect(everything).not.toContain("sana.private");
    expect(everything).not.toContain("margallamart.pk");
  });

  it("reads the error type a tool gave its result, and a plain tool error otherwise", () => {
    expect(errorTypeOfResult(toolError("Wait a minute.", "rate_limited"), "error")).toBe("rate_limited");
    expect(errorTypeOfResult({ isError: true, content: [] }, "error")).toBe("tool_error");
    expect(errorTypeOfResult({ content: [] }, "ok")).toBeNull();
    expect(errorTypeOfResult(toolError("Confirm first."), "confirmation_requested")).toBeNull();
  });

  it("keeps the error type out of what the client receives", () => {
    const sent = JSON.stringify(toolError("The database couldn't complete this request.", "database"));
    expect(JSON.parse(sent)).toEqual({ isError: true, content: [{ type: "text", text: "The database couldn't complete this request." }] });
  });

  it("names a thrown error by its kind or Postgres code, never its message", () => {
    const pg = Object.assign(new Error("duplicate key: (orders@gulshanmart.pk)"), { code: "23505", table: "customers" });
    expect(errorTypeOfThrown(pg)).toBe("exception:23505");
    expect(errorTypeOfThrown(new TypeError("cannot read owner@client.pk"))).toBe("exception:TypeError");
    expect(errorTypeOfThrown(new ProtocolError(-32602, "bad arguments"))).toBe("protocol:-32602");
  });

  it("logs only the host of the app's client ID", () => {
    expect(clientHost("https://claude.ai/oauth/mcp-oauth-client-metadata")).toBe("claude.ai");
    expect(clientHost("https://chatgpt.com/oauth/x?secret=1")).toBe("chatgpt.com");
    expect(clientHost("Zx81kQ_random-registered-id")).toBe("registered-client");
  });
});

describe("spans (src/observability/spans.ts)", () => {
  it("return the work's result, and work outside a request too", async () => {
    await expect(inSpan("test.span", { "test.attribute": 1, "test.missing": undefined }, async () => 42)).resolves.toBe(42);
  });

  it("pass the work's own error on unchanged", async () => {
    const error = new Error("boom");
    await expect(inSpan("test.span", {}, async () => Promise.reject(error))).rejects.toBe(error);
  });

  it("run the work once, even when it fails", async () => {
    let runs = 0;
    await expect(
      inSpan("test.span", {}, async () => {
        runs += 1;
        throw new Error("once");
      }),
    ).rejects.toThrow("once");
    expect(runs).toBe(1);
  });
});
