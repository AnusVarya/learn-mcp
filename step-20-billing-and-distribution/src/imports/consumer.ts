import { env } from "cloudflare:workers";
import * as z from "zod";
import { findMembership } from "../auth/membership";
import { planEndedSince } from "../billing/store";
import { forTenant, type TenantContext as DbTenant } from "../db/client";
import { logSafely } from "../db/safe-error";
import { publishEvents } from "../events/queue";
import { OrderRejected } from "../sales/create-order";
import { placeOrder } from "../sales/place-order";
import { lookupPlacement } from "../tenant/router";
import { TenantEnvelope } from "../tenant/keys";
import { ImportMessage } from "./messages";
import { ORDER_IMPORTS_DLQ, ORDER_IMPORTS_QUEUE } from "./queue";
import { checkOrder, groupOrders, sameReason } from "./rows";
import {
  finishIfComplete,
  findImport,
  markImportFailed,
  markImportRefused,
  markImportRunning,
  recordCreatedRows,
  recordFailedRows,
  rowsWithResults,
} from "./store";

// The Worker's queue consumer (step 12): Cloudflare calls queue() in
// src/index.ts with a batch of messages from either queue, and this decides
// what happens to each message.
//
// Every message is settled on its own, with msg.ack() or msg.retry(). Without
// that, one failing message would make Cloudflare deliver the whole batch
// again, so one bad import would hold up everyone else's.
//
// Which errors retry, and which don't:
//
//   Retry (msg.retry, with a growing delay): failures that may clear by
//   themselves. Neon, Hyperdrive or D1 unreachable or timing out, a dropped
//   connection: anything thrown that this file doesn't recognise. Nothing of
//   the failed order was kept (its transaction rolled back), and orders the
//   message already created are skipped next time, so a retry is safe. After
//   3 retries the message goes to the dead-letter queue (below).
//
//   Don't retry (msg.ack), because the same message would fail the same way:
//     - the message can't be read (wrong shape or version);
//     - its import isn't this company's, or wasn't started by this user;
//     - the import is already done, refused or failed;
//     - the user who started it is no longer a member, or no longer an admin
//       (the import is marked refused, with the reason);
//     - a row is wrong (a bad date or quantity, an unknown customer or
//       product): its order's rows are recorded as failed, with the reason,
//       and the rest of the message goes on.
//
// Idempotency: import_rows' primary key is (company, import, row number).
// Before an order is created its rows are looked up, and an order whose rows
// already have results is skipped; the order and its rows' results are
// written in one transaction, so a second delivery racing the first can't
// create the order again (see recordCreatedRows).

/** What a message comes to: settled for good, or to be tried again later. */
type Outcome = "settled" | "retry";

/** 30 seconds, then 60, then 120: time for a short outage to clear. */
export function retryDelay(attempts: number): number {
  return Math.min(30 * 2 ** Math.max(attempts - 1, 0), 600);
}

/** Called by queue() in src/index.ts for every batch, from either queue. */
export async function handleQueue(batch: MessageBatch<unknown>): Promise<void> {
  const handle =
    batch.queue === ORDER_IMPORTS_QUEUE ? importMessage : batch.queue === ORDER_IMPORTS_DLQ ? deadLetter : undefined;
  if (!handle) {
    // A queue this Worker doesn't know: leave the messages for whoever should
    // have them (they retry, then go to that queue's dead-letter queue).
    console.error({ event: "queue.unknown", queue: batch.queue, messages: batch.messages.length });
    batch.retryAll();
    return;
  }
  // One at a time: orders for one company are numbered under a lock anyway,
  // and it keeps the consumer's use of Neon connections small.
  for (const message of batch.messages) {
    let outcome: Outcome;
    try {
      outcome = await handle(message.body);
    } catch (error) {
      // Unrecognised, so treated as passing: try again later.
      logSafely(`${batch.queue}: message ${message.id} failed (attempt ${message.attempts})`, error);
      outcome = "retry";
    }
    if (outcome === "retry") message.retry({ delaySeconds: retryDelay(message.attempts) });
    else message.ack();
  }
}

/** The envelope and import ID alone, for a message whose rows can't be read. */
const MessageHead = z.object({ tenant: TenantEnvelope, importId: z.uuid() });

/**
 * Reads a message, or settles what can be settled when it can't be read: if at
 * least its company and import can be read, that import is marked failed, so
 * it finishes instead of waiting forever.
 */
async function readMessage(body: unknown, queue: string): Promise<ImportMessage | null> {
  const parsed = ImportMessage.safeParse(body);
  if (parsed.success) return parsed.data;
  // Never log the body: it holds the company's customers and products.
  console.error({ event: "import.unreadable", queue, issues: parsed.error.issues.length });
  const head = MessageHead.safeParse(body);
  if (head.success) {
    const { tenant, importId } = head.data;
    const db = await companyDatabase(tenant.orgId);
    await forTenant(db, (q) => markImportFailed(q, tenant.orgId, importId, "Part of this import couldn't be read, so it was stopped. Import the file again."), {
      write: true,
    });
  }
  return null;
}

/** The company's database, chosen by the step 7 tenant router, never by the message. */
async function companyDatabase(orgId: string): Promise<DbTenant> {
  const placement = await lookupPlacement(orgId);
  return { orgId, database: placement.database };
}

/**
 * Whether the person who started the import may still import, read from D1
 * now (never from the message, which may have waited hours). null means yes;
 * otherwise the reason it was stopped, for the user.
 */
async function stillAllowed(userId: string, orgId: string, queuedAt: Date): Promise<string | null> {
  // Step 20: the plan the import was accepted under may have been cancelled while it waited.
  if (await planEndedSince(orgId, queuedAt)) {
    return "Stopped: the company's paid plan ended after this import was queued, so its remaining rows were not imported.";
  }
  const membership = await findMembership(env.AUTH_DB, userId, orgId);
  if (!membership) {
    return "Stopped: the person who started this import is no longer a member of the company, so its remaining rows were not imported.";
  }
  if (membership.role !== "admin") {
    return "Stopped: the person who started this import is no longer an admin of the company, so its remaining rows were not imported.";
  }
  return null;
}

/** Postgres's unique_violation: here, another delivery recorded these rows first. */
function isDuplicate(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "23505";
}

/** One message from the order-imports queue. */
async function importMessage(body: unknown): Promise<Outcome> {
  const message = await readMessage(body, ORDER_IMPORTS_QUEUE);
  if (!message) return "settled";
  // Whose work this is comes only from the envelope, set from the verified
  // request that started the import. The rows never name a company.
  const { orgId, userId } = message.tenant;
  const { importId } = message;
  const db = await companyDatabase(orgId);

  // The import must be this company's (row-level security hides any other
  // company's), started by this user, and still in progress.
  const found = await forTenant(db, (q) => findImport(q, orgId, importId));
  if (!found || found.created_by !== userId) {
    console.error({ event: "import.not_found", orgId, importId, requestId: message.tenant.requestId });
    return "settled";
  }
  if (found.status !== "queued" && found.status !== "running") return "settled";

  await forTenant(db, (q) => markImportRunning(q, orgId, importId), { write: true });

  for (const { ref, rows } of groupOrders(message.rows)) {
    const rowNumbers = rows.map((r) => r.row);
    // Done by an earlier delivery of this message: skip it.
    const done = await forTenant(db, (q) => rowsWithResults(q, orgId, importId, rowNumbers));
    if (done.size > 0) continue;

    const checked = checkOrder(ref, rows);
    if (!checked.ok) {
      await forTenant(db, (q) => recordFailedRows(q, orgId, importId, checked.reasons), { write: true });
      continue;
    }

    // Authority at run time: right before each order is written, not once
    // for the whole import, because a removal or demotion can land at any moment.
    const refused = await stillAllowed(userId, orgId, found.created_at);
    if (refused) {
      await forTenant(db, (q) => markImportRefused(q, orgId, importId, refused), { write: true });
      console.log({ event: "import.refused", orgId, importId, userId });
      return "settled";
    }

    try {
      // The order and its rows' results together: both or neither. No
      // order.created for an imported order, but it can reach the month's target (step 15).
      const events = await forTenant(
        db,
        async (q) => {
          const placed = await placeOrder(q, message.tenant, checked.order, { announce: false });
          await recordCreatedRows(q, orgId, importId, rowNumbers, placed.order.order_id);
          return placed.events;
        },
        { write: true },
      );
      if (events > 0) await publishEvents(message.tenant);
    } catch (error) {
      if (isDuplicate(error)) continue; // another delivery got here first; its order stands
      if (error instanceof OrderRejected) {
        const reason = `Order ${ref} wasn't created: ${error.message}`;
        await forTenant(db, (q) => recordFailedRows(q, orgId, importId, sameReason(rows, reason)), { write: true });
        continue;
      }
      throw error; // something passing: retry the message
    }
  }

  await forTenant(db, (q) => finishIfComplete(q, orgId, importId), { write: true });
  return "settled";
}

/**
 * One message from the dead-letter queue: its rows ran out of retries. Each
 * row with no result yet is recorded as failed, so the import can finish and
 * get_import_status can say which rows to import again. Rows that were
 * created keep their result.
 *
 * Recording a failure creates nothing for the user, so this doesn't re-check
 * their role; it still only touches the import of the company in the
 * envelope, in that company's database.
 */
async function deadLetter(body: unknown): Promise<Outcome> {
  const message = await readMessage(body, ORDER_IMPORTS_DLQ);
  if (!message) return "settled";
  const { orgId, userId } = message.tenant;
  const { importId } = message;
  const db = await companyDatabase(orgId);
  const found = await forTenant(db, (q) => findImport(q, orgId, importId));
  if (!found || found.created_by !== userId) {
    console.error({ event: "import.not_found", queue: ORDER_IMPORTS_DLQ, orgId, importId });
    return "settled";
  }
  const reason =
    "Not imported: this row's part of the import failed several times, probably because the database was " +
    "unavailable. Import this row again.";
  await forTenant(
    db,
    async (q) => {
      await recordFailedRows(q, orgId, importId, sameReason(message.rows, reason));
      await finishIfComplete(q, orgId, importId);
    },
    { write: true },
  );
  console.log({ event: "import.dead_lettered", orgId, importId, rows: message.rows.length });
  return "settled";
}
