import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { connect } from "./helpers";

const sample = {
  account: "Karachi Foods",
  kind: "follow_up",
  title: "Wants a price list by Friday",
  body: "Called Ali. He wants our wholesale price list by Friday.",
};

describe("notes tools", () => {
  it("lists saved notes without their bodies", async () => {
    const client = await connect();
    const created = await client.callTool({ name: "create_note", arguments: sample });
    const { id } = created.structuredContent as { id: string };

    const listed = await client.callTool({ name: "list_notes", arguments: { limit: 50 } });
    expect(listed.isError).not.toBe(true);
    const { notes } = listed.structuredContent as { notes: Array<Record<string, unknown>> };
    const summary = notes.find((note) => note.id === id);
    expect(summary).toMatchObject({ account: sample.account, kind: sample.kind, title: sample.title });
    expect(summary).not.toHaveProperty("body");

    await client.close();
  });

  it("returns a recoverable error for a note that doesn't exist", async () => {
    const client = await connect();
    const result = await client.callTool({ name: "get_note", arguments: { id: "ffffffffffffffff" } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("list_notes");
    await client.close();
  });

  it("deletes a note so it can no longer be read or deleted again", async () => {
    const client = await connect();
    const created = await client.callTool({ name: "create_note", arguments: sample });
    const { id } = created.structuredContent as { id: string };

    const deleted = await client.callTool({ name: "delete_note", arguments: { id } });
    expect(deleted.isError).not.toBe(true);
    expect(deleted.structuredContent).toMatchObject({ deleted: { id, title: sample.title } });

    expect((await client.callTool({ name: "get_note", arguments: { id } })).isError).toBe(true);
    expect((await client.callTool({ name: "delete_note", arguments: { id } })).isError).toBe(true);
    await client.close();
  });
});

// The text of an error result, which is what the model reads.
const errorText = (result: { content?: unknown }) => JSON.stringify(result.content);

describe("errors the model can act on", () => {
  it("explains a malformed note ID and points to list_notes", async () => {
    const client = await connect();
    const result = await client.callTool({ name: "get_note", arguments: { id: "note-1" } });
    expect(result.isError).toBe(true);
    expect(errorText(result)).toContain("16 lowercase hex characters");
    expect(errorText(result)).toContain("list_notes");
    await client.close();
  });

  it("says how to fix a title that is too long", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "create_note",
      arguments: { ...sample, title: "x".repeat(101) },
    });
    expect(result.isError).toBe(true);
    expect(errorText(result)).toContain("title can be at most 100 characters");
    await client.close();
  });

  it("lists the allowed kinds when the kind is unknown", async () => {
    const client = await connect();
    const result = await client.callTool({ name: "create_note", arguments: { ...sample, kind: "phone" } });
    expect(result.isError).toBe(true);
    expect(errorText(result)).toContain("'follow_up'");
    await client.close();
  });

  it("hides a KV failure behind a safe message that warns against a blind retry", async () => {
    const client = await connect();
    // Make the next KV write fail, as if KV were briefly unavailable.
    const put = vi.spyOn(env.NOTES, "put").mockRejectedValueOnce(new Error("KV internal error 10001"));
    try {
      const result = await client.callTool({ name: "create_note", arguments: sample });
      expect(result.isError).toBe(true);
      expect(errorText(result)).toContain("Call list_notes to check");
      expect(errorText(result)).not.toContain("10001"); // no internal details
    } finally {
      put.mockRestore();
      await client.close();
    }
  });
});
