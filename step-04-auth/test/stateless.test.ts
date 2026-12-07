import { describe, expect, it } from "vitest";
import { connect } from "./helpers";

describe("stateless /mcp", () => {
  it("keeps 20 notes saved by concurrent calls, each readable by a later call", async () => {
    const client = await connect();
    const titles = Array.from({ length: 20 }, (_, i) => `Note ${i + 1}`);

    // Fire all 20 at once. Each is its own POST to /mcp and gets its own
    // McpServer, so nothing can survive between them except what is in KV.
    const created = await Promise.all(
      titles.map((title) =>
        client.callTool({
          name: "create_note",
          arguments: { account: "Karachi Foods", kind: "call", title, body: `Body of ${title}` },
        }),
      ),
    );

    // Every call got its own note with a unique ID.
    const ids = created.map((result) => {
      expect(result.isError).not.toBe(true);
      return (result.structuredContent as { id: string }).id;
    });
    expect(new Set(ids).size).toBe(20);

    // Later requests read each note back from KV, not from any server's memory.
    const read = await Promise.all(ids.map((id) => client.callTool({ name: "get_note", arguments: { id } })));
    read.forEach((result, i) => {
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ id: ids[i], title: titles[i], body: `Body of ${titles[i]}` });
    });

    await client.close();
  });
});
