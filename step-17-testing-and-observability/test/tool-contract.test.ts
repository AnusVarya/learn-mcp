import { describe, expect, it } from "vitest";
import { TOOL_SCOPES } from "../src/auth/scopes";
import { connect } from "./helpers";

// Step 17: the server's contract with the model, pinned as a snapshot.
//
// A tool's name, description, annotations and input schema are what the model
// reads to decide which tool to call and with what. Other tests check parts
// of them (annotations, scopes, input bounds), but a reworded description, a
// new optional argument or a renamed tool passes them all, and can still
// change which tool the model picks. This test fails on any such change and
// shows it as a diff in __snapshots__/tool-contract.test.ts.snap.
//
// When it fails:
//   1. Read the diff. If the change is a mistake, fix the code.
//   2. If you meant it, run `npm test -- -u` to accept it, and commit the
//      updated snapshot with the change.
//   3. Run the evals again (npm run evals), because the model may now choose
//      differently. A contract change without an eval run isn't finished.

describe("the contract the model reads", () => {
  it("lists exactly these tools, with these descriptions, annotations, scopes and schemas", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const contract = [...tools]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((tool) => ({
        name: tool.name,
        title: tool.title,
        scope: TOOL_SCOPES[tool.name],
        annotations: tool.annotations,
        description: tool.description,
        inputSchema: tool.inputSchema,
        outputSchema: tool.outputSchema,
        // The widget a tool opens, if any (MCP Apps).
        meta: tool._meta,
      }));
    expect(contract).toMatchSnapshot();
  });

  it("serves exactly these resources", async () => {
    const client = await connect();
    const { resources } = await client.listResources();
    const listed = [...resources]
      .sort((a, b) => a.uri.localeCompare(b.uri))
      .map(({ uri, name, mimeType, description }) => ({ uri, name, mimeType, description }));
    expect(listed).toMatchSnapshot();
  });
});
