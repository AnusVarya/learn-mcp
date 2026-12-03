import { describe, expect, it } from "vitest";
import { connect } from "./helpers";

const textOf = (result: { messages: Array<{ content: unknown }> }) =>
  result.messages.map((message) => (message.content as { text?: string }).text ?? "").join("\n");

describe("summarize_notes prompt", () => {
  it("is listed with one optional tag argument", async () => {
    const client = await connect();
    const { prompts } = await client.listPrompts();
    const prompt = prompts.find((p) => p.name === "summarize_notes");
    expect(prompt).toBeDefined();
    expect(prompt?.arguments).toEqual([expect.objectContaining({ name: "tag" })]);
    expect(prompt?.arguments?.[0]?.required).not.toBe(true);
    await client.close();
  });

  it("without a tag, tells the model to use the notes tools for the last 7 days", async () => {
    const client = await connect();
    const result = await client.getPrompt({ name: "summarize_notes" });
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]?.role).toBe("user");
    const text = textOf(result);
    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");
    expect(text).toContain("note://");
    expect(text).toMatch(/at or after \d{4}-\d{2}-\d{2}T/);
    expect(text).not.toContain("Keep only the notes whose kind");
    await client.close();
  });

  it("with a tag, keeps only notes of that kind", async () => {
    const client = await connect();
    const result = await client.getPrompt({ name: "summarize_notes", arguments: { tag: "follow_up" } });
    expect(textOf(result)).toContain('Keep only the notes whose kind is "follow_up"');
    await client.close();
  });

  it("rejects a tag that isn't a note kind with -32602", async () => {
    const client = await connect();
    await expect(
      client.getPrompt({ name: "summarize_notes", arguments: { tag: "urgent" } }),
    ).rejects.toMatchObject({ code: -32602 });
    await client.close();
  });

  it("suggests note kinds as the user types the tag", async () => {
    const client = await connect();
    const result = await client.complete({
      ref: { type: "ref/prompt", name: "summarize_notes" },
      argument: { name: "tag", value: "f" },
    });
    expect(result.completion.values).toEqual(["follow_up"]);
    await client.close();
  });
});
