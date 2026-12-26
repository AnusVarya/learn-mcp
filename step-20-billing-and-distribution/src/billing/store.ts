import { type Db, forTenant } from "../db/client";
import { SHARED_DATABASE } from "../tenant/databases";
import type { PaidPlan, Plan } from "./plans";

// Billing rows. Every function takes the company from a verified source: the
// signed-in admin's membership (checkout.ts) or the stored Checkout session
// (webhook.ts). All in the shared database, dedicated companies included.

const forCompany = <T>(orgId: string, work: (db: Db) => Promise<T>, options: { write?: boolean } = {}) =>
  forTenant({ orgId, database: SHARED_DATABASE }, work, options);

export type Billing = { plan: Plan; status: string; customerId: string | null; subscriptionId: string | null };

export async function readBilling(orgId: string): Promise<Billing> {
  return forCompany(orgId, async (db) => {
    const { rows } = await db.query<Billing>(
      `SELECT plan, status, stripe_customer_id AS "customerId", stripe_subscription_id AS "subscriptionId"
         FROM public.company_billing WHERE org_id = $1`,
      [orgId],
    );
    return rows[0] ?? { plan: "free", status: "none", customerId: null, subscriptionId: null };
  });
}

export async function recordCheckoutSession(orgId: string, sessionId: string, plan: PaidPlan, userId: string): Promise<void> {
  await forCompany(
    orgId,
    (db) =>
      db.query("INSERT INTO public.checkout_sessions (org_id, session_id, plan, created_by) VALUES ($1, $2, $3, $4)", [
        orgId,
        sessionId,
        plan,
        userId,
      ]),
    { write: true },
  );
}

/** The plan this session was created to buy, as the server recorded it. */
export async function sessionPlan(orgId: string, sessionId: string): Promise<PaidPlan | null> {
  return forCompany(orgId, async (db) => {
    const { rows } = await db.query<{ plan: PaidPlan }>(
      "SELECT plan FROM public.checkout_sessions WHERE org_id = $1 AND session_id = $2",
      [orgId, sessionId],
    );
    return rows[0]?.plan ?? null;
  });
}

export type PlanChange = {
  eventId: string;
  type: string;
  created: number;
  plan: Plan;
  status: string;
  customerId: string;
  subscriptionId: string;
  /** Set when a Checkout session started this subscription. Only that may replace the company's subscription. */
  sessionId?: string;
};

export type Applied = "applied" | "duplicate" | "older" | "other_subscription";

/**
 * Applies one Stripe event to one company, in one transaction: the event ID is
 * stored with the change, so a failure undoes both and Stripe's retry works.
 */
export async function applyPlanChange(orgId: string, change: PlanChange): Promise<Applied> {
  return forCompany(
    orgId,
    async (db) => {
      const first = await db.query(
        "INSERT INTO public.stripe_events (org_id, event_id, type, created) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
        [orgId, change.eventId, change.type, change.created],
      );
      if (first.rowCount === 0) return "duplicate";
      if (change.sessionId) {
        await db.query("UPDATE public.checkout_sessions SET subscription_id = $3 WHERE org_id = $1 AND session_id = $2", [
          orgId,
          change.sessionId,
          change.subscriptionId,
        ]);
      }
      // Make sure there's a row, then lock it, so two events take turns.
      await db.query("INSERT INTO public.company_billing (org_id) VALUES ($1) ON CONFLICT DO NOTHING", [orgId]);
      const { rows } = await db.query<{ last: string; subscription: string | null; status: string }>(
        `SELECT last_event_created AS last, stripe_subscription_id AS subscription, status
           FROM public.company_billing WHERE org_id = $1 FOR UPDATE`,
        [orgId],
      );
      const current = rows[0]!;
      if (change.created < Number(current.last)) return "older";
      const same = current.subscription === change.subscriptionId;
      // An old subscription's events never touch the plan bought after it.
      if (!same && !change.sessionId) return "other_subscription";
      // A cancelled subscription never comes back, even for an event from the same second.
      if (same && current.status === "canceled") return "older";
      await db.query(
        `UPDATE public.company_billing
            SET plan = $2, status = $3, stripe_customer_id = $4, stripe_subscription_id = $5,
                last_event_created = $6, updated_at = now()
          WHERE org_id = $1`,
        [orgId, change.plan, change.status, change.customerId, change.subscriptionId, change.created],
      );
      return "applied";
    },
    { write: true },
  );
}

/**
 * Whether the company lost its paid plan after `since`, the moment a piece of
 * queued work was accepted. Such work stops at its next run-time check. Work
 * accepted on the Free plan, or after the cancellation, isn't affected.
 */
export async function planEndedSince(orgId: string, since: Date): Promise<boolean> {
  return forCompany(orgId, async (db) => {
    const { rowCount } = await db.query(
      `SELECT 1 FROM public.company_billing
        WHERE org_id = $1 AND plan = 'free' AND updated_at > $2
          AND status IN ('canceled', 'unpaid', 'incomplete_expired', 'paused')`,
      [orgId, since],
    );
    return (rowCount ?? 0) > 0;
  });
}
