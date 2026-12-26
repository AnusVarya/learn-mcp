import type { McpServer } from "@modelcontextprotocol/server";
import type { Client } from "pg";
import { describe, expect, it, vi } from "vitest";
import { auditToolCalls, outcomeOf, summariseArgs } from "../src/audit/audit";
import { forTenant } from "../src/db/client";
import { connect, rpc, tenant } from "./helpers";
import { asOwnerFor, sqlErrorCode } from "./pg";

// Step 16: the audit log of tool calls (src/audit/audit.ts, migration 0018,
// threat model R9). Who, which tool, when, how it ended; never a secret or
// personal text.

describe("what an audit row may hold", () => {
  it("keeps IDs, codes, dates and numbers, and only the shape of anything personal or secret", () => {
    expect(
      summariseArgs({
        email: "ayesha.khan@karachi-foods.pk",
        customer: "Gulshan Mart",
        csv: "order_ref,customer\nR-1,Gulshan Mart",
        lines: [{ product: "Saffron 1g", quantity: 2 }],
        run_id: "3f2b8c1e-9d4a-4b7e-8f21-6a5c0d9e1b23",
        currency: "PKR",
        limit: 10,
        confirmation: "v1.eyJwIjp7fX0.c2ln",
        typed_confirmation: "ayesha.khan@karachi-foods.pk",
      }),
    ).toEqual({
      email: "a***@karachi-foods.pk",
      customer: "[text, 12 chars]",
      csv: "[text, 35 chars]",
      lines: "[1 items]",
      run_id: "3f2b8c1e-9d4a-4b7e-8f21-6a5c0d9e1b23",
      currency: "PKR",
      limit: 10,
      confirmation: "[present]",
      typed_confirmation: "[present]",
    });
  });

  it("names how a call ended", () => {
    expect(outcomeOf({ content: [] })).toBe("ok");
    expect(outcomeOf({ isError: true, content: [] })).toBe("error");
    expect(outcomeOf({ isError: true, content: [], structuredContent: { confirmation_required: true } })).toBe("confirmation_requested");
    expect(outcomeOf({ resultType: "input_required", inputRequests: {} })).toBe("confirmation_requested");
  });
});

describe("a tool that throws something unexpected", () => {
  it("answers a plain error: the detail stays in the logs, redacted", async () => {
    // A stand-in server that keeps what auditToolCalls registers.
    let registered: ((...args: unknown[]) => Promise<unknown>) | undefined;
    const fake = { registerTool: (_n: string, _c: object, cb: (...args: unknown[]) => Promise<unknown>) => (registered = cb) } as unknown as McpServer;
    auditToolCalls(fake, tenant("u-throw", "o-throw", "admin"));
    fake.registerTool("boom", {}, async () => {
      throw new Error("connect to postgres://owner:hunter2hunter2@db failed for owner@client.pk");
    });

    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const answer = JSON.stringify(await registered!({}, {}));
    const logged = JSON.stringify(errors.mock.calls);
    errors.mockRestore();
    expect(answer).toContain("Something went wrong on the server");
    for (const leak of ["hunter2", "owner@client.pk", "postgres://"]) expect(answer).not.toContain(leak);
    expect(logged).not.toContain("hunter2");
    expect(logged).not.toContain("owner@client.pk");
  });
});

describe("the audit_log table", () => {
  type AuditRow = { user_id: string; client_id: string; tool: string; outcome: string; args_summary: Record<string, unknown>; duration_ms: number };
  const rowsFor = (orgId: string, userId: string) =>
    asOwnerFor(orgId, async (db) =>
      (await db.query<AuditRow>("SELECT user_id, client_id, tool, outcome, args_summary, duration_ms FROM audit_log WHERE org_id = $1 AND user_id = $2 ORDER BY at", [orgId, userId])).rows,
    );

  it("gets one row per tool call: who, which tool, how it ended, with no personal text", async () => {
    const who = tenant(`audit-${crypto.randomUUID().slice(0, 8)}`, `audit-co-${crypto.randomUUID().slice(0, 8)}`, "admin");
    const client = await connect(who);
    await client.callTool({ name: "view_draft", arguments: {} });
    await client.close();
    // The row is written after the answer (waitUntil), so give it a moment.
    await vi.waitFor(async () => expect(await rowsFor(who.orgId, who.userId)).toHaveLength(1), { timeout: 10_000, interval: 200 });
    const confirm = await rpc(who, "tools/call", { name: "remove_member", arguments: { email: "ayesha.khan@karachi-foods.pk" } });
    expect((confirm.result as { resultType?: string }).resultType).toBe("input_required");
    await vi.waitFor(async () => expect(await rowsFor(who.orgId, who.userId)).toHaveLength(2), { timeout: 10_000, interval: 200 });

    const [view, removal] = await rowsFor(who.orgId, who.userId);
    expect(view).toMatchObject({ user_id: who.userId, client_id: who.clientId, tool: "view_draft", outcome: "ok", args_summary: {} });
    expect(removal).toMatchObject({ tool: "remove_member", outcome: "confirmation_requested", args_summary: { email: "a***@karachi-foods.pk" } });
    expect(JSON.stringify(removal)).not.toContain("ayesha.khan");
    expect(view!.duration_ms).toBeGreaterThanOrEqual(0);
  });

  it("is append-only for the Worker: its role can't change or delete a row", async () => {
    const orgId = `audit-ro-${crypto.randomUUID().slice(0, 8)}`;
    const db = { orgId, database: "HYPERDRIVE" as const };
    await forTenant(
      db,
      (q) =>
        q.query(
          "INSERT INTO audit_log (org_id, user_id, client_id, tool, outcome, args_summary, duration_ms, request_id) VALUES ($1, 'u', 'c', 'view_draft', 'ok', '{}', 1, 'r')",
          [orgId],
        ),
      { write: true },
    );
    for (const statement of ["UPDATE audit_log SET outcome = 'error'", "DELETE FROM audit_log"]) {
      // sqlErrorCode only uses query(), which the Worker's own client has too.
      const code = await forTenant(db, (q) => sqlErrorCode(q as Client, statement), { write: true });
      expect(code, statement).toBe("42501"); // insufficient_privilege
    }
  });

  it("refuses a row that breaks its own rules, such as a made-up outcome", async () => {
    const orgId = `audit-ck-${crypto.randomUUID().slice(0, 8)}`;
    const insert = (outcome: string, summary: string) =>
      forTenant(
        { orgId, database: "HYPERDRIVE" },
        (q) =>
          sqlErrorCode(
            q as Client,
            "INSERT INTO audit_log (org_id, user_id, client_id, tool, outcome, args_summary, duration_ms, request_id) VALUES ($1, 'u', 'c', 'view_draft', $2, $3::jsonb, 1, 'r')",
            [orgId, outcome, summary],
          ),
        { write: true },
      );
    expect(await insert("whatever", "{}")).toBe("23514"); // check_violation
    expect(await insert("ok", JSON.stringify({ csv: "x".repeat(3000) }))).toBe("23514"); // a summary too big to be a summary
    expect(await insert("ok", "{}")).toBeNull();
  });
});
