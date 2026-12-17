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

/** Who the sweep's messages are from: no person, just this job. It may only re-send what was already recorded. */
export const SWEEP_USER = "service-event-sweep";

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
