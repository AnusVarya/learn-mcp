import type { Client as McpClient } from "@modelcontextprotocol/client";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ImportMessage } from "../src/imports/messages";
import { connect, tenant } from "./helpers";
import { asOwnerFor } from "./pg";

// bulk_import_orders, the producer side (step 12): it checks the file,
// records the import in Neon for the caller's company, and sends the rows to
// the queue in messages that carry the tenant envelope. The queue binding's
// sendBatch is watched (and stopped from delivering), so these tests read
// every message the real send code produced; the consumer that processes them
// has tests of its own.

const sent = { messages: [] as unknown[], fail: false };

type ToolResult = { isError?: boolean; content?: unknown; structuredContent?: unknown };
type Queued = { import_id: string; status: string; total_rows: number; total_orders: number; messages: number };
const text = (result: ToolResult) =>
  (result.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("\n");

const HEADER = "order_ref,customer,order_date,product,quantity";
const company = `import-test-${crypto.randomUUID().slice(0, 8)}`;
const admin = tenant(`admin-${crypto.randomUUID().slice(0, 8)}`, company, "admin");
const member = tenant(`member-${crypto.randomUUID().slice(0, 8)}`, company, "member");

/** The imports rows of this test's company, as the owner (row-level security set to it). */
const importsOf = (orgId = company) =>
  asOwnerFor(orgId, async (db) =>
    (
      await db.query<{ import_id: string; created_by: string; status: string; total_rows: number; total_orders: number; message_count: number; status_reason: string | null }>(
        "SELECT import_id::text, created_by, status, total_rows, total_orders, message_count, status_reason FROM imports WHERE org_id = $1 ORDER BY created_at",
        [orgId],
      )
    ).rows,
  );

let asAdmin: McpClient;
let asMember: McpClient;
beforeAll(async () => {
  asAdmin = await connect(admin);
  asMember = await connect(member);
});
afterAll(async () => {
  await asAdmin.close();
  await asMember.close();
});
beforeEach(() => {
  sent.messages.length = 0;
  sent.fail = false;
  vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (batch) => {
    if (sent.fail) throw new Error("queue unavailable");
    for (const request of batch) sent.messages.push(request.body);
    // What sendBatch answers: how much is waiting on the queue.
    return { metadata: { metrics: { backlogCount: sent.messages.length, backlogBytes: 0 } } };
  });
});
afterEach(() => vi.restoreAllMocks());

const importCsv = async (csv: string, as = asAdmin) =>
  (await as.callTool({ name: "bulk_import_orders", arguments: { csv } })) as ToolResult;

describe("bulk_import_orders", () => {
  it("is marked as a write that adds and isn't safe to repeat", async () => {
    const { tools } = await asAdmin.listTools();
    const tool = tools.find((t) => t.name === "bulk_import_orders");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  });

  it("records the import for the caller's company and queues whole orders in enveloped messages", async () => {
    // 20 orders of 3 rows: 60 rows, packed 16 orders (48 rows) then 4 (12 rows).
    const rows = Array.from({ length: 60 }, (_, i) => `IMP-${Math.floor(i / 3)},Gulshan Mart,2026-12-01,Product ${i % 3},${i + 1}`);
    const result = await importCsv([HEADER, ...rows].join("\n"));
    expect(result.isError).toBeFalsy();
    const queued = result.structuredContent as Queued;
    expect(queued).toMatchObject({ status: "queued", total_rows: 60, total_orders: 20, messages: 2 });
    expect(text(result)).toContain(`get_import_status with import_id ${queued.import_id}`);

    // In Neon: queued, for this company, started by this admin.
    const recorded = (await importsOf()).find((r) => r.import_id === queued.import_id);
    expect(recorded).toEqual({
      import_id: queued.import_id,
      created_by: admin.userId,
      status: "queued",
      total_rows: 60,
      total_orders: 20,
      message_count: 2,
      status_reason: null,
    });

    // On the queue: valid messages, each with this request's envelope and import ID.
    const messages = sent.messages.map((m) => ImportMessage.parse(m));
    expect(messages).toHaveLength(2);
    for (const message of messages) {
      expect(message.tenant).toEqual({ orgId: company, userId: admin.userId, requestId: admin.requestId });
      expect(message.importId).toBe(queued.import_id);
      expect(message.rows.length).toBeLessThanOrEqual(50);
    }
    // Every row exactly once, and no order split across messages.
    expect(messages.flatMap((m) => m.rows.map((r) => r.row)).sort((a, b) => a - b)).toEqual(Array.from({ length: 60 }, (_, i) => i + 1));
    const [first, second] = messages.map((m) => new Set(m.rows.map((r) => r.order_ref)));
    for (const ref of first!) expect(second!.has(ref)).toBe(false);
  });

  it("refuses company and user IDs added to the arguments, and files the import for the signed-in company", async () => {
    const csv = `${HEADER}\nX-1,Gulshan Mart,,Sugar 1kg,1`;
    // Step 16: inputs are strict, so naming a company stops the call before the tool runs.
    const refused = (await asAdmin.callTool({
      name: "bulk_import_orders",
      arguments: { csv, org_id: "other-company", orgId: "other-company", user_id: "someone-else" },
    })) as ToolResult;
    expect(refused.isError).toBe(true);
    expect(sent.messages).toEqual([]);
    const result = await importCsv(csv, asAdmin);
    expect(result.isError).toBeFalsy();
    const message = ImportMessage.parse(sent.messages[0]);
    expect(message.tenant).toMatchObject({ orgId: company, userId: admin.userId });
    expect(await importsOf("other-company")).toEqual([]);
  });

  it("refuses a member before reading the file, and records nothing", async () => {
    const before = (await importsOf()).length;
    const result = await importCsv(`${HEADER}\nM-1,Gulshan Mart,,Sugar 1kg,1`, asMember);
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/only admins of this company can import orders in bulk/);
    expect(sent.messages).toEqual([]);
    expect(await importsOf()).toHaveLength(before);
  });

  it("refuses a file the user must fix, saying what to fix, and records and sends nothing", async () => {
    const before = (await importsOf()).length;
    for (const [csv, why] of [
      [`company,${HEADER}\nother-co,A-1,Gulshan Mart,,Sugar 1kg,1`, /'company' column/],
      ["customer,product,quantity\nGulshan Mart,Sugar 1kg,1", /header must be exactly: order_ref,customer,order_date,product,quantity/],
      [`${HEADER}\nA-1,Gulshan Mart,,Sugar 1kg`, /row 1 has 4 values, not 5/],
    ] as const) {
      const result = await importCsv(csv);
      expect(result.isError).toBe(true);
      expect(text(result)).toMatch(why);
      expect(text(result)).toMatch(/Nothing was imported\.$/);
    }
    expect(sent.messages).toEqual([]);
    expect(await importsOf()).toHaveLength(before);
  });

  it("marks the import failed, and says it's safe to retry, when the queue can't take it", async () => {
    sent.fail = true;
    const result = await importCsv(`${HEADER}\nF-1,Gulshan Mart,,Sugar 1kg,1`);
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/couldn't be queued, so no orders were created\. It's safe to call bulk_import_orders again/);
    const latest = (await importsOf()).at(-1);
    expect(latest).toMatchObject({ status: "failed", status_reason: "The import couldn't be queued, so no orders were created." });
  });
});
