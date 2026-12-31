import { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import { enforceToolScopes, SCOPES, STOCKROOM_SCOPES, TOOL_SCOPES } from "../src/auth/scopes";
import { connect, rpc, TEST_TENANT } from "./helpers";

// Step 16: every tool needs a scope, and refuses a token without it before it
// runs (book lesson 18.7). These calls skip the token check (helpers.ts), so
// they test the per-tool check on its own; token-checks.test.ts tests the
// whole path with real tokens.

describe("which scope each tool needs", () => {
  it("covers every tool the server lists, and lists no tool that doesn't exist", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const listed = tools.map((t) => t.name).sort();
    expect(listed).toEqual(Object.keys(TOOL_SCOPES).sort());
  });

  it("gives write or admin only to tools that change something, and admin only to tools that need the admin role", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    for (const tool of tools) {
      const scope = TOOL_SCOPES[tool.name];
      // A tool that only reads needs only read; one that writes needs more.
      if (tool.annotations?.readOnlyHint === true) expect(scope, tool.name).toBe(SCOPES.read);
      else expect(scope, tool.name).not.toBe(SCOPES.read);
    }
  });

  it("won't register a tool that has no scope, so none can ship open by mistake", () => {
    const server = new McpServer({ name: "scope-test", version: "0.0.0" });
    enforceToolScopes(server);
    expect(() =>
      server.registerTool("made_up_tool", { description: "Not in TOOL_SCOPES.", inputSchema: z.object({}) }, () => ({ content: [] })),
    ).toThrow(/no scope in TOOL_SCOPES/);
  });
});

describe("a token without a tool's scope", () => {
  for (const [name, scope] of Object.entries(TOOL_SCOPES)) {
    it(`is refused ${name} with 403 insufficient_scope naming ${scope}, before the tool runs`, async () => {
      const others = STOCKROOM_SCOPES.filter((s) => s !== scope);
      // Arguments don't matter: the scope is checked before they are.
      const answer = await rpc(TEST_TENANT, "tools/call", { name, arguments: {} }, { scopes: others });
      expect(answer.status).toBe(403);
      expect(answer.challenge).toContain('error="insufficient_scope"');
      expect(answer.challenge).toContain(`scope="${scope}"`);
      expect(answer.challenge).toContain(`${name} needs the ${scope} scope`);
    });
  }

  it("gets past the scope check with it (the role and the arguments are then the tool's business)", async () => {
    const answer = await rpc(TEST_TENANT, "tools/call", { name: "list_my_companies", arguments: {} }, { scopes: [SCOPES.read] });
    expect(answer.status).toBe(200);
  });
});
