import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { Identity } from "../src/auth/identity";
import { connect } from "./helpers";

// Two people in the same company, and the first person again in another
// company. Each must see only their own notes, in that company.
const ayesha: Identity = { userId: "ayesha", orgId: "karachi-foods", role: "member", clientId: "test-client" };
const bilal: Identity = { userId: "bilal", orgId: "karachi-foods", role: "admin", clientId: "test-client" };
const ayeshaElsewhere: Identity = { ...ayesha, orgId: "lahore-traders" };

const note = {
  account: "Gulshan Mart",
  kind: "call",
  title: "Asked about bulk rice prices",
  body: "Wants a quote for 200 bags by Monday.",
};

type ToolResult = { isError?: boolean; content?: unknown; structuredContent?: unknown };
const text = (result: ToolResult) =>
  (result.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("\n");

describe("each user sees only their own notes", () => {
  it("doesn't let another user read, list or delete a user's note", async () => {
    const asAyesha = await connect(ayesha);
    const created = (await asAyesha.callTool({ name: "create_note", arguments: note })) as ToolResult;
    const { id } = created.structuredContent as { id: string };

    const asBilal = await connect(bilal);
    // Not found, exactly as for an ID that doesn't exist, so nothing leaks.
    const read = (await asBilal.callTool({ name: "get_note", arguments: { id } })) as ToolResult;
    expect(read.isError).toBe(true);
    expect(text(read)).toContain("No note has the ID");

    const listed = (await asBilal.callTool({ name: "list_notes", arguments: {} })) as ToolResult;
    const ids = (listed.structuredContent as { notes: Array<{ id: string }> }).notes.map((n) => n.id);
    expect(ids).not.toContain(id);

    await expect(asBilal.readResource({ uri: `note://${id}` })).rejects.toMatchObject({ code: -32602 });

    const deleted = (await asBilal.callTool({ name: "delete_note", arguments: { id } })) as ToolResult;
    expect(deleted.isError).toBe(true);
    // Bilal's attempt changed nothing: Ayesha can still read her note.
    const stillThere = (await asAyesha.callTool({ name: "get_note", arguments: { id } })) as ToolResult;
    expect(stillThere.isError).toBeFalsy();

    await asAyesha.close();
    await asBilal.close();
  });

  it("keeps the same user's notes separate in each company", async () => {
    const inKarachi = await connect(ayesha);
    const created = (await inKarachi.callTool({ name: "create_note", arguments: note })) as ToolResult;
    const { id } = created.structuredContent as { id: string };

    const inLahore = await connect(ayeshaElsewhere);
    const read = (await inLahore.callTool({ name: "get_note", arguments: { id } })) as ToolResult;
    expect(read.isError).toBe(true);

    await inKarachi.close();
    await inLahore.close();
  });

  it("stores each note under the company and user", async () => {
    const client = await connect(ayesha);
    const created = (await client.callTool({ name: "create_note", arguments: note })) as ToolResult;
    const { id } = created.structuredContent as { id: string };
    expect(await env.NOTES.get(`org:karachi-foods:user:ayesha:note:${id}`)).not.toBeNull();
    await client.close();
  });
});

describe("list_company_members is admin-only", () => {
  // The company and its two members, as Better Auth would store them.
  beforeAll(async () => {
    const now = new Date().toISOString();
    const user = (id: string, name: string) =>
      env.AUTH_DB.prepare(
        `insert or replace into "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") values (?, ?, ?, 0, ?, ?)`,
      ).bind(id, name, `${id}@example.com`, now, now);
    const member = (id: string, userId: string, role: string) =>
      env.AUTH_DB.prepare(
        `insert or replace into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, 'karachi-foods', ?, ?, ?)`,
      ).bind(id, userId, role, now);
    await env.AUTH_DB.batch([
      user("ayesha", "Ayesha"),
      user("bilal", "Bilal"),
      env.AUTH_DB.prepare(
        `insert or replace into "organization" ("id", "name", "slug", "createdAt") values ('karachi-foods', 'Karachi Foods', 'karachi-foods', ?)`,
      ).bind(now),
      member("m-ayesha", "ayesha", "member"),
      member("m-bilal", "bilal", "admin"),
    ]);
  });

  it("refuses a member with a 403-style error", async () => {
    const client = await connect(ayesha);
    const result = (await client.callTool({ name: "list_company_members", arguments: {} })) as ToolResult;
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Forbidden (403)");
    expect(text(result)).not.toContain("bilal@example.com"); // no member data leaks
    await client.close();
  });

  it("lists the company's members for an admin", async () => {
    const client = await connect(bilal);
    const result = (await client.callTool({ name: "list_company_members", arguments: {} })) as ToolResult;
    expect(result.isError).toBeFalsy();
    const { members } = result.structuredContent as { members: Array<{ email: string; role: string }> };
    expect(members.map((m) => [m.email, m.role])).toEqual([
      ["ayesha@example.com", "member"],
      ["bilal@example.com", "admin"],
    ]);
    await client.close();
  });
});
