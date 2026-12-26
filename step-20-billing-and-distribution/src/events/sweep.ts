import { env } from "cloudflare:workers";
import { listCompanyIds } from "../auth/membership";
import type { EventMessage } from "./messages";
import { MAX_PER_SEND, sendEventMessages } from "./queue";

// The safety net behind publishEvents, run every hour by the cron trigger in
// wrangler.jsonc: one "sweep" message per company, and the consumer publishes
// whatever that company's outbox still holds.
//
// It can't ask Neon which companies have something waiting: row-level security
// shows a transaction one company's rows only, and there's no role that sees
// them all. So the list of companies comes from D1 and each is checked on its own.
//
// Hourly, not every minute, because each run wakes Neon, and a database that
// is woken all day uses up the free plan's compute hours.

/**
 * Who the sweep's messages are from: no person, just this job (book lesson
 * 20.14, a program with no person behind it). Its scope is the least the job
 * needs, and the events consumer enforces it (src/events/consumer.ts):
 *
 *   - It may only ask for a company's already-recorded events to be offered
 *     again ("sweep" messages). Its one write is marking those events as
 *     offered. It never creates an order, changes a setting, approves
 *     anything or acts as a person.
 *   - Every delivery it leads to is still checked against the receiving
 *     person's current membership, as any delivery is.
 *   - A "sweep" message must carry exactly this identity, and no other kind
 *     of message may carry a service identity at all.
 *   - Its runs are logged as the service ("events.sweep", actor below).
 *
 * Better Auth's user IDs are random letters and digits, so no person's ID can
 * start with "service-".
 */
export const SWEEP_USER = "service-event-sweep";

/** Whether an envelope's user is a service identity rather than a person. */
export const isServiceIdentity = (userId: string): boolean => userId.startsWith("service-");

export async function sweepOutboxes(): Promise<void> {
  const requestId = crypto.randomUUID();
  let after = "";
  for (;;) {
    const companies = await listCompanyIds(env.AUTH_DB, after, MAX_PER_SEND);
    if (companies.length > 0) {
      await sendEventMessages(
        companies.map((orgId): EventMessage => ({ v: 1, kind: "sweep", tenant: { orgId, userId: SWEEP_USER, requestId } })),
      );
    }
    if (companies.length < MAX_PER_SEND) return;
    after = companies.at(-1)!;
  }
}
