import type { Db } from "../db/client";
import { orderCreatedData, thresholdReachedData } from "../events/definitions";
import { recordEvent } from "../events/outbox";
import type { TenantEnvelope } from "../tenant/keys";
import { type CreatedOrder, createOrder, type NewOrder } from "./create-order";

// Creates an order together with the events it causes (step 15), all in the
// caller's transaction: if anything fails, the order and its events are both
// undone. create_order, submit_draft and the import consumer all come through
// here, so there's no way to add an order that the events don't know about.
//
// Nothing is sent from here. After the commit the caller calls publishEvents
// (src/events/queue.ts) if `events` isn't 0.

export type PlacedOrder = { order: CreatedOrder; events: number };

/**
 * `announce: false` leaves out order.created, for bulk imports: one file can
 * hold hundreds of orders, and nobody wants that many alerts. They still count
 * towards the month's target.
 */
export async function placeOrder(db: Db, tenant: TenantEnvelope, newOrder: NewOrder, { announce = true } = {}): Promise<PlacedOrder> {
  const order = await createOrder(db, tenant.orgId, newOrder);
  let events = 0;
  if (announce && (await recordEvent(db, tenant, { name: "order.created", subject: order.order_id, data: orderCreatedData(order) }))) events++;

  const reached = await targetReachedBy(db, tenant.orgId, order);
  if (reached) {
    const data = thresholdReachedData(reached);
    if (await recordEvent(db, tenant, { name: "sales.threshold_reached", subject: `${data.month}:${data.threshold}`, data })) events++;
  }
  return { order, events };
}

/**
 * Whether this order took the current month's sales from below the company's
 * monthly target to the target or past it.
 *
 * The target is the playbook's monthly_revenue_target (step 10), read from Neon
 * in this transaction and never from a cache. There's no "last target sent" to
 * keep: the month's total before and after this order says whether it was the
 * one, and createOrder's lock means no other order can be counted in between.
 *
 * No event when there's no target, when the order is dated in another month, or
 * when the company's currency isn't rupees: the target is in its own currency
 * and orders are in rupees, so comparing the two would be wrong.
 */
async function targetReachedBy(db: Db, orgId: string, order: CreatedOrder) {
  const { rows } = await db.query<{ month: string; total: number; threshold: number }>(
    `WITH this_month AS (
       SELECT date_trunc('month', current_date)::date AS first,
              (date_trunc('month', current_date) + interval '1 month')::date AS next
     ), sales AS (
       SELECT coalesce(sum(round(i.quantity * i.unit_price, 2)), 0) AS total
       FROM this_month AS m
       JOIN orders AS o ON o.org_id = $1 AND o.order_date >= m.first AND o.order_date < m.next
       JOIN order_items AS i ON i.org_id = $1 AND i.order_id = o.order_id
     )
     SELECT to_char(m.first, 'YYYY-MM') AS month, s.total::float8 AS total, p.monthly_revenue_target::float8 AS threshold
     FROM this_month AS m
     CROSS JOIN sales AS s
     JOIN public.tenant_playbook AS p ON p.org_id = $1
     LEFT JOIN public.tenant_settings AS c ON c.org_id = $1
     WHERE $2::date >= m.first AND $2::date < m.next
       AND coalesce(c.currency, 'PKR') = 'PKR'
       AND s.total >= p.monthly_revenue_target
       AND s.total - $3::numeric < p.monthly_revenue_target`,
    [orgId, order.order_date, order.total],
  );
  return rows[0] ?? null;
}
