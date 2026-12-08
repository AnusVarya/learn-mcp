import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { Identity } from "../src/auth/identity";
import { connect } from "./helpers";

// Two people in the same company, with different roles.
const ayesha: Identity = { userId: "ayesha", orgId: "karachi-foods", role: "member", clientId: "test-client" };
const bilal: Identity = { userId: "bilal", orgId: "karachi-foods", role: "admin", clientId: "test-client" };

type ToolResult = { isError?: boolean; content?: unknown; structuredContent?: unknown };
const text = (result: ToolResult) =>
  (result.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("\n");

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
