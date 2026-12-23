import type { Client as McpClient } from "@modelcontextprotocol/client";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { copyDemoCompany } from "../scripts/seed-demo";
import { retryDelay } from "../src/imports/consumer";
import { ImportMessage } from "../src/imports/messages";
import { ORDER_IMPORTS_DLQ, ORDER_IMPORTS_QUEUE } from "../src/imports/queue";
import worker from "../src/index";
import type { Tier } from "../src/tenant/context";
import { connect, tenant } from "./helpers";
import { asOwnerFor } from "./pg";

// The queue consumer (step 12): the Worker's queue() handler, given batches
// built with the test plugin's createMessageBatch, exactly as Cloudflare would
// deliver them. The messages come from the real bulk_import_orders tool;
// sendBatch is watched so nothing is delivered on its own, and each test
// delivers them itself, as often and in whatever order it needs: twice for a
// retried message, after a removal for authority at run time, to the
// dead-letter queue for one that ran out of retries.

const run = crypto.randomUUID().slice(0, 8);
const HEADER = "order_ref,customer,order_date,product,quantity";
const PRODUCTS = ["Sunflower Oil 5L", "Basmati Rice 5kg", "Saffron 1g", "Red Lentils 1kg", "Black Tea 950g", "Canola Oil 3L"];

type Company = { orgId: string; tier: Tier; database: "shared" | "enterprise" };
const shared: Company = { orgId: `consumer-${run}`, tier: "shared", database: "shared" };
const dedicated: Company = { orgId: `consumer-d-${run}`, tier: "dedicated", database: "enterprise" };

// ---- Setup: two companies with the demo data, and admins in D1 ----

const now = new Date().toISOString();
async function addAdmin(company: Company, label: string): Promise<string> {
  const userId = `${label}-${crypto.randomUUID().slice(0, 8)}`;
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(`insert into "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") values (?, ?, ?, 0, ?, ?)`).bind(
      userId,
      label,
      `${userId}@stockroom.test`,
      now,
      now,
    ),
    env.AUTH_DB.prepare(`insert or ignore into "organization" ("id", "name", "slug", "createdAt") values (?, ?, ?, ?)`).bind(
      company.orgId,
      company.orgId,
      company.orgId,
      now,
    ),
    env.AUTH_DB.prepare(`insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, 'admin', ?)`).bind(
      `m-${userId}`,
      company.orgId,
      userId,
      now,
    ),
  ]);
  return userId;
}

beforeAll(async () => {
  await asOwnerFor(shared.orgId, (db) => copyDemoCompany(db, shared.orgId));
  // The dedicated company: its sales only in the dedicated database, and its
  // row in the tenants catalog (shared database) sending the router there.
  await asOwnerFor(dedicated.orgId, (db) => copyDemoCompany(db, dedicated.orgId), "enterprise");
  await asOwnerFor(dedicated.orgId, (db) =>
    db.query("INSERT INTO public.tenants (org_id, tier, database_binding, reason) VALUES ($1, 'dedicated', 'HYPERDRIVE_ENTERPRISE', 'Consumer tests')", [
      dedicated.orgId,
    ]),
  );
});

// ---- Starting an import with the real tool, keeping its messages ----

let captured: unknown[] = [];
beforeEach(() => {
  captured = [];
  vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (batch) => {
    for (const request of batch) captured.push(request.body);
    return { metadata: { metrics: { backlogCount: captured.length, backlogBytes: 0 } } };
  });
});
afterEach(() => vi.restoreAllMocks());

const clients: McpClient[] = [];
afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
});

/** Starts an import as `userId` and returns its ID and its messages, undelivered. */
async function startImport(company: Company, userId: string, rows: string[]): Promise<{ importId: string; messages: ImportMessage[] }> {
  const client = await connect(tenant(userId, company.orgId, "admin", company.tier));
  clients.push(client);
  const result = (await client.callTool({ name: "bulk_import_orders", arguments: { csv: [HEADER, ...rows].join("\n") } })) as {
    isError?: boolean;
    structuredContent?: { import_id: string };
  };
  if (result.isError) throw new Error(`bulk_import_orders failed: ${JSON.stringify(result)}`);
  const messages = captured.map((m) => ImportMessage.parse(m));
  captured = [];
  return { importId: result.structuredContent!.import_id, messages };
}

/** Delivers messages to the Worker's queue() as one batch, and returns what it acked and retried. */
async function deliver(queue: string, bodies: unknown[], attempts = 1) {
  const batch = createMessageBatch(
    queue,
    bodies.map((body) => ({ id: crypto.randomUUID(), timestamp: Date.now(), attempts, body })),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch);
  const result = await getQueueResult(batch, ctx);
  return { ...result, ids: batch.messages.map((m) => m.id) };
}

// ---- Reading back what happened, as the owner ----

type ImportState = { status: string; status_reason: string | null; finished: boolean };
type RowResult = { row_number: number; outcome: string; order_id: string | null; reason: string | null };

const importState = (company: Company, importId: string) =>
  asOwnerFor(
    company.orgId,
    async (db) =>
      (
        await db.query<ImportState>("SELECT status, status_reason, finished_at IS NOT NULL AS finished FROM imports WHERE org_id = $1 AND import_id = $2", [
          company.orgId,
          importId,
        ])
      ).rows[0],
    company.database,
  );
const rowResults = (company: Company, importId: string) =>
  asOwnerFor(
    company.orgId,
    async (db) =>
      (
        await db.query<RowResult>(
          "SELECT row_number, outcome, order_id, reason FROM import_rows WHERE org_id = $1 AND import_id = $2 ORDER BY row_number",
          [company.orgId, importId],
        )
      ).rows,
    company.database,
  );
const orderCount = (company: Company, database = company.database) =>
  asOwnerFor(
    company.orgId,
    async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [company.orgId])).rows[0]!.n,
    database,
  );

/** n one-row orders, each its own order_ref, so 51 of them make two messages. */
const oneRowOrders = (n: number, prefix: string) =>
  Array.from({ length: n }, (_, i) => `${prefix}-${i + 1},Gulshan Mart,,${PRODUCTS[i % PRODUCTS.length]},1`);

describe("the order-imports consumer", () => {
  it("creates every valid order, records each failed row with its reason, and finishes the import", async () => {
    const admin = await addAdmin(shared, "valid");
    const before = await orderCount(shared);
    const { importId, messages } = await startImport(shared, admin, [
      "G-1,Gulshan Mart,2026-12-01,Sunflower Oil 5L,2", // row 1  } one order
      "G-1,Gulshan Mart,2026-12-01,Basmati Rice 5kg,1", // row 2  }
      "L-1,accounts@libertygrocers.pk,,Saffron 1g,3", // row 3: by email, today
      "X-1,Nobody Traders,,Saffron 1g,1", // row 4: unknown customer
      "Q-1,Gulshan Mart,,Red Lentils 1kg,zero", // row 5: bad quantity
      "F-1,Gulshan Mart,2099-01-01,Red Lentils 1kg,1", // row 6: in the future
      "M-1,Gulshan Mart,,Red Lentils 1kg,1", // row 7  } two customers in one order:
      "M-1,Liberty Grocers,,Black Tea 950g,1", // row 8  } row 8 is wrong, row 7 isn't
    ]);
    expect(messages).toHaveLength(1);

    const result = await deliver(ORDER_IMPORTS_QUEUE, messages);
    expect(result.explicitAcks).toEqual(result.ids);
    expect(result.retryMessages).toEqual([]);

    expect(await importState(shared, importId)).toEqual({ status: "done", status_reason: null, finished: true });
    expect(await orderCount(shared)).toBe(before + 2);
    const rows = await rowResults(shared, importId);
    expect(rows.map((r) => [r.row_number, r.outcome])).toEqual([
      [1, "created"],
      [2, "created"],
      [3, "created"],
      [4, "failed"],
      [5, "failed"],
      [6, "failed"],
      [7, "failed"],
      [8, "failed"],
    ]);
    expect(rows[0]!.order_id).toMatch(/^SO-\d+$/);
    expect(rows[1]!.order_id).toBe(rows[0]!.order_id); // G-1's two rows are one order
    expect(rows[2]!.order_id).not.toBe(rows[0]!.order_id);
    expect(rows[3]!.reason).toMatch(/^Order X-1 wasn't created: No customer is called 'Nobody Traders'/);
    expect(rows[4]!.reason).toMatch(/row 5's quantity 'zero' must be a whole number from 1 to 10,000/);
    expect(rows[5]!.reason).toMatch(/^Order F-1 wasn't created: The order date 2099-01-01 is in the future/);
    expect(rows[6]!.reason).toMatch(/because of a problem in row 8; this row is fine/);
    expect(rows[7]!.reason).toMatch(/customer 'Liberty Grocers' differs from row 7's 'Gulshan Mart'/);
  });

  it("creates each order once when a message is delivered again, one after the other or at the same time", async () => {
    const admin = await addAdmin(shared, "twice");
    const first = await startImport(shared, admin, oneRowOrders(5, "T"));
    const before = await orderCount(shared);
    await deliver(ORDER_IMPORTS_QUEUE, first.messages);
    expect(await orderCount(shared)).toBe(before + 5);
    // The same message again, as at-least-once delivery may do.
    const again = await deliver(ORDER_IMPORTS_QUEUE, first.messages, 2);
    expect(again.explicitAcks).toEqual(again.ids);
    expect(await orderCount(shared)).toBe(before + 5);

    // Two copies at once: both find no results yet and both try; the primary
    // key on (company, import, row) lets only one keep its orders.
    const second = await startImport(shared, admin, oneRowOrders(5, "C"));
    await Promise.all([deliver(ORDER_IMPORTS_QUEUE, second.messages), deliver(ORDER_IMPORTS_QUEUE, second.messages)]);
    expect(await orderCount(shared)).toBe(before + 10);
    const rows = await rowResults(shared, second.importId);
    expect(rows).toHaveLength(5);
    expect(new Set(rows.map((r) => r.order_id)).size).toBe(5);
    expect(await importState(shared, second.importId)).toMatchObject({ status: "done" });
  });

  it.each([
    ["removed from the company", `delete from "member" where "userId" = ?`, /no longer a member of the company/],
    ["demoted to member", `update "member" set "role" = 'member' where "userId" = ?`, /no longer an admin of the company/],
  ])("stops the import when its owner is %s mid-import, and writes nothing more", async (_what, sql, reason) => {
    const admin = await addAdmin(shared, "mid");
    const { importId, messages } = await startImport(shared, admin, oneRowOrders(51, "R"));
    expect(messages.map((m) => m.rows.length)).toEqual([50, 1]);
    await deliver(ORDER_IMPORTS_QUEUE, [messages[0]]);
    const before = await orderCount(shared);

    await env.AUTH_DB.prepare(sql).bind(admin).run();
    const result = await deliver(ORDER_IMPORTS_QUEUE, [messages[1]]);

    expect(result.explicitAcks).toEqual(result.ids); // settled: retrying won't help
    expect(await orderCount(shared)).toBe(before);
    expect(await importState(shared, importId)).toEqual({ status: "refused", status_reason: expect.stringMatching(reason), finished: true });
    expect((await rowResults(shared, importId)).map((r) => r.row_number)).not.toContain(51);
  });

  // Step 16, authority at run time (AGENTS.md): the role is read again right
  // before each order is written, so a change half way through an import
  // stops it there. 51 rows make two messages; the change lands between them.
  for (const [change, how, reason] of [
    ["removed", (userId: string) => env.AUTH_DB.prepare(`delete from "member" where "userId" = ?`).bind(userId).run(), /no longer a member of the company/],
    ["demoted", (userId: string) => env.AUTH_DB.prepare(`update "member" set "role" = 'member' where "userId" = ?`).bind(userId).run(), /no longer an admin of the company/],
  ] as const) {
    it(`writes no more orders once the person who started it is ${change} mid-run`, async () => {
      const admin = await addAdmin(shared, change);
      const { importId, messages } = await startImport(shared, admin, oneRowOrders(51, change === "removed" ? "RM" : "DM"));
      expect(messages).toHaveLength(2);
      const before = await orderCount(shared);

      await deliver(ORDER_IMPORTS_QUEUE, [messages[0]]);
      expect(await orderCount(shared)).toBe(before + 50);

      await how(admin);
      const result = await deliver(ORDER_IMPORTS_QUEUE, [messages[1]]);
      expect(result.explicitAcks).toEqual(result.ids); // settled: retrying wouldn't change the answer
      expect(await orderCount(shared)).toBe(before + 50); // the last row's order was never written
      const state = await importState(shared, importId);
      expect(state).toMatchObject({ status: "refused", finished: true });
      expect(state!.status_reason).toMatch(reason);
    });
  }

  it("writes nothing for a message whose envelope names another company or another user", async () => {
    const admin = await addAdmin(shared, "victim");
    const { importId, messages } = await startImport(shared, admin, oneRowOrders(2, "V"));
    const message = messages[0]!;
    const otherCompany: Company = { orgId: `consumer-other-${run}`, tier: "shared", database: "shared" };
    const outsider = await addAdmin(otherCompany, "outsider");
    const colleague = await addAdmin(shared, "colleague");
    const before = await orderCount(shared);

    const result = await deliver(ORDER_IMPORTS_QUEUE, [
      // A's import ID, under another company's envelope: that company has no such import.
      { ...message, tenant: { ...message.tenant, orgId: otherCompany.orgId, userId: outsider } },
      // A's import, under another admin of A: not who started it.
      { ...message, tenant: { ...message.tenant, userId: colleague } },
    ]);

    expect(result.explicitAcks).toEqual(result.ids);
    expect(await orderCount(shared)).toBe(before);
    expect(await orderCount(otherCompany)).toBe(0);
    expect(await rowResults(shared, importId)).toEqual([]);
    expect(await importState(shared, importId)).toMatchObject({ status: "queued" });
  });

  it("retries a message, after a delay and without writing, when the membership check can't run", async () => {
    const admin = await addAdmin(shared, "outage");
    const { importId, messages } = await startImport(shared, admin, oneRowOrders(2, "O"));
    const before = await orderCount(shared);

    vi.spyOn(env.AUTH_DB, "prepare").mockImplementation(() => {
      throw new Error("D1 is unavailable");
    });
    const failed = await deliver(ORDER_IMPORTS_QUEUE, messages);
    expect(failed.explicitAcks).toEqual([]);
    // Retried, not acked. (The test plugin doesn't report the delay asked for;
    // retryDelay's own test below checks it.)
    expect(failed.retryMessages.map((m) => m.msgId)).toEqual(failed.ids);
    expect(await orderCount(shared)).toBe(before);
    expect(await rowResults(shared, importId)).toEqual([]);

    vi.mocked(env.AUTH_DB.prepare).mockRestore();
    // Cloudflare redelivers it (attempt 2), and this time it goes through.
    const retried = await deliver(ORDER_IMPORTS_QUEUE, messages, 2);
    expect(retried.explicitAcks).toEqual(retried.ids);
    expect(await orderCount(shared)).toBe(before + 2);
    expect(await importState(shared, importId)).toMatchObject({ status: "done" });
  });

  it("waits longer before each retry: 30 seconds, then 60, then 120, at most 10 minutes", () => {
    expect([1, 2, 3, 4, 10].map(retryDelay)).toEqual([30, 60, 120, 240, 600]);
  });

  it("settles a message it can't read, and fails its import if it can tell which one", async () => {
    const admin = await addAdmin(shared, "garbled");
    const { importId, messages } = await startImport(shared, admin, oneRowOrders(1, "U"));
    const result = await deliver(ORDER_IMPORTS_QUEUE, ["not a message", { ...messages[0], rows: "garbled" }]);
    expect(result.explicitAcks).toEqual(result.ids);
    expect(await importState(shared, importId)).toEqual({
      status: "failed",
      status_reason: expect.stringMatching(/couldn't be read/),
      finished: true,
    });
  });

  it("creates a dedicated company's orders in its own database, through the tenant router", async () => {
    const admin = await addAdmin(dedicated, "dedicated");
    const before = await orderCount(dedicated);
    const { importId } = await (async () => {
      const started = await startImport(dedicated, admin, oneRowOrders(3, "D"));
      await deliver(ORDER_IMPORTS_QUEUE, started.messages);
      return started;
    })();
    expect(await orderCount(dedicated)).toBe(before + 3);
    expect(await orderCount(dedicated, "shared")).toBe(0);
    expect(await importState(dedicated, importId)).toMatchObject({ status: "done" });
  });

  it("leaves a batch from a queue it doesn't know for that queue's own consumer", async () => {
    const result = await deliver("some-other-queue", [{ hello: "world" }]);
    expect(result.retryBatch).toMatchObject({ retry: true });
    expect(result.explicitAcks).toEqual([]);
  });
});

describe("the dead-letter queue's consumer", () => {
  it("marks a dead-lettered message's rows failed, so the import finishes", async () => {
    const admin = await addAdmin(shared, "dead");
    const { importId, messages } = await startImport(shared, admin, oneRowOrders(3, "DL"));
    const result = await deliver(ORDER_IMPORTS_DLQ, messages, 1);
    expect(result.explicitAcks).toEqual(result.ids);
    const rows = await rowResults(shared, importId);
    expect(rows.map((r) => r.outcome)).toEqual(["failed", "failed", "failed"]);
    expect(rows[0]!.reason).toMatch(/failed several times.*Import this row again/);
    expect(await importState(shared, importId)).toMatchObject({ status: "done", finished: true });
  });

  it("keeps the rows that were created before the message ran out of retries", async () => {
    const admin = await addAdmin(shared, "partial");
    const { importId, messages } = await startImport(shared, admin, oneRowOrders(2, "P"));
    await deliver(ORDER_IMPORTS_QUEUE, messages);
    const before = await rowResults(shared, importId);
    await deliver(ORDER_IMPORTS_DLQ, messages);
    expect(await rowResults(shared, importId)).toEqual(before);
    expect(before.every((r) => r.outcome === "created")).toBe(true);
  });
});

// ---- get_import_status: what the user sees of all this ----

type Status = {
  import_id: string;
  status: string;
  status_reason: string | null;
  finished: boolean;
  rows_total: number;
  rows_created: number;
  rows_failed: number;
  rows_pending: number;
  orders_total: number;
  orders_created: number;
  failed_rows: Array<{ row: number; reason: string }>;
  more_failed_rows: number;
  recent_imports?: Array<{ import_id: string }>;
};
type StatusResult = { isError?: boolean; content?: unknown; structuredContent?: Status };
const statusText = (r: StatusResult) => (r.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n");

/** get_import_status as `userId` (any role may check their own imports). */
async function getStatus(company: Company, userId: string, args: Record<string, unknown> = {}, role: "admin" | "member" = "admin") {
  const client = await connect(tenant(userId, company.orgId, role, company.tier));
  clients.push(client);
  return (await client.callTool({ name: "get_import_status", arguments: args })) as StatusResult;
}

describe("get_import_status", () => {
  it("is marked read-only and safe to repeat", async () => {
    const client = await connect(tenant("reader", shared.orgId, "member"));
    clients.push(client);
    const tool = (await client.listTools()).tools.find((t) => t.name === "get_import_status");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  });

  it("shows a queued import as not finished, with every row still waiting", async () => {
    const admin = await addAdmin(shared, "waiting");
    const { importId } = await startImport(shared, admin, oneRowOrders(3, "W"));
    const result = await getStatus(shared, admin, { import_id: importId });
    expect(result.structuredContent).toMatchObject({ status: "queued", finished: false, rows_total: 3, rows_created: 0, rows_failed: 0, rows_pending: 3 });
    expect(statusText(result)).toMatch(/call get_import_status again in a little while; don't start the import again/i);
  });

  it("reports rows created and rows failed with their reasons once the consumer has finished", async () => {
    const admin = await addAdmin(shared, "report");
    const { importId, messages } = await startImport(shared, admin, [
      "A-1,Gulshan Mart,,Sunflower Oil 5L,1",
      "A-1,Gulshan Mart,,Saffron 1g,2",
      "B-1,Nobody Traders,,Saffron 1g,1",
      "C-1,Gulshan Mart,,Saffron 1g,-4",
    ]);
    await deliver(ORDER_IMPORTS_QUEUE, messages);
    const result = await getStatus(shared, admin, { import_id: importId });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      status: "done",
      finished: true,
      rows_total: 4,
      rows_created: 2,
      rows_failed: 2,
      rows_pending: 0,
      orders_total: 3,
      orders_created: 1,
      more_failed_rows: 0,
    });
    expect(result.structuredContent!.failed_rows).toEqual([
      { row: 3, reason: expect.stringMatching(/No customer is called 'Nobody Traders'/) },
      { row: 4, reason: expect.stringMatching(/quantity '-4' must be a whole number/) },
    ]);
    expect(statusText(result)).toMatch(/^Import \S+ is finished: 2 of 4 rows created \(1 of 3 orders\), 2 failed, 0 not imported\./);
    expect(statusText(result)).toContain("- Row 3: Order B-1 wasn't created");
  });

  it("shows failed rows 20 at a time, with how many more there are", async () => {
    const admin = await addAdmin(shared, "pages");
    const { importId, messages } = await startImport(
      shared,
      admin,
      Array.from({ length: 25 }, (_, i) => `BAD-${i + 1},Gulshan Mart,,Saffron 1g,lots`),
    );
    await deliver(ORDER_IMPORTS_QUEUE, messages);
    const first = await getStatus(shared, admin, { import_id: importId });
    expect(first.structuredContent!.failed_rows.map((f) => f.row)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(first.structuredContent!.more_failed_rows).toBe(5);
    expect(statusText(first)).toContain("5 more failed rows; call again with after_row 20 to see them.");
    const next = await getStatus(shared, admin, { import_id: importId, after_row: 20 });
    expect(next.structuredContent!.failed_rows.map((f) => f.row)).toEqual([21, 22, 23, 24, 25]);
    expect(next.structuredContent!.more_failed_rows).toBe(0);
  });

  it("says why an import was stopped, and which rows were not imported", async () => {
    const admin = await addAdmin(shared, "stopped");
    const { importId, messages } = await startImport(shared, admin, oneRowOrders(51, "S"));
    await deliver(ORDER_IMPORTS_QUEUE, [messages[0]]);
    await env.AUTH_DB.prepare(`update "member" set "role" = 'member' where "userId" = ?`).bind(admin).run();
    await deliver(ORDER_IMPORTS_QUEUE, [messages[1]]);
    // Now a member, they can still check their own import.
    const result = await getStatus(shared, admin, { import_id: importId }, "member");
    expect(result.structuredContent).toMatchObject({ status: "refused", finished: true, rows_created: 50, rows_failed: 0, rows_pending: 1 });
    expect(statusText(result)).toMatch(/was stopped: 50 of 51 rows created .* 1 not imported\.\nStopped: the person who started this import is no longer an admin/);
  });

  it("shows only the caller's own imports: not a colleague's, and not another company's", async () => {
    const admin = await addAdmin(shared, "owner");
    const { importId } = await startImport(shared, admin, oneRowOrders(1, "OWN"));
    const colleague = await addAdmin(shared, "nosy");
    const asColleague = await getStatus(shared, colleague, { import_id: importId });
    expect(asColleague.isError).toBe(true);
    expect(statusText(asColleague)).toMatch(new RegExp(`No import ${importId} was started by this user in this company`));
    expect((await getStatus(shared, colleague)).isError).toBe(true);
    // The same user ID in another company sees nothing of this one.
    const elsewhere: Company = { orgId: `consumer-else-${run}`, tier: "shared", database: "shared" };
    const asElsewhere = await getStatus(elsewhere, admin, { import_id: importId });
    expect(asElsewhere.isError).toBe(true);
    expect(JSON.stringify(asElsewhere)).not.toContain("OWN-1");
  });

  it("without an import_id, shows the latest import and lists the others", async () => {
    const admin = await addAdmin(shared, "many");
    const older = await startImport(shared, admin, oneRowOrders(1, "OLD"));
    const newer = await startImport(shared, admin, oneRowOrders(2, "NEW"));
    const result = await getStatus(shared, admin);
    expect(result.structuredContent).toMatchObject({ import_id: newer.importId, rows_total: 2 });
    expect(result.structuredContent!.recent_imports!.map((i) => i.import_id)).toEqual([older.importId]);
  });
});
