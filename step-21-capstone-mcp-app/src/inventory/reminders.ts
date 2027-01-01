import { findMembership } from "../auth/membership";
import { getCompanySettings } from "../company/settings";
import { type Db, forTenant } from "../db/client";
import type { TenantEnvelope } from "../tenant/keys";
import type { PoStatus } from "./purchase-orders";

// The reminders the purchase-order Workflow records, and what it reads to
// decide. It never approves, sends or receives anything.

export type ReminderKind = "approval" | "delivery";
export type ReminderLevel = "reminder" | "escalation";

export type OrderState = {
  status: PoStatus;
  /** Seconds until the day after the expected date begins, in the company's time zone. 0 or less: late. */
  seconds_until_late: number;
};

export async function orderState(tenant: TenantEnvelope, poNumber: number): Promise<OrderState | null> {
  const zone = (await getCompanySettings(tenant))?.time_zone ?? "UTC";
  return forTenant(tenant, async (db) => {
    const { rows } = await db.query<OrderState>(
      `SELECT status, ceil(extract(epoch FROM (((expected_date + 1)::timestamp AT TIME ZONE $3) - now())))::int AS seconds_until_late
       FROM purchase_orders WHERE org_id = $1 AND po_number = $2`,
      [tenant.orgId, poNumber, zone],
    );
    return rows[0] ?? null;
  });
}

/**
 * Records one reminder, if the person the run acts for is still in the company
 * and the order is still waiting for it. Safe to run twice.
 */
export async function raiseReminder(
  db_: D1Database,
  tenant: TenantEnvelope,
  poNumber: number,
  kind: ReminderKind,
  level: ReminderLevel,
): Promise<"raised" | "not_due" | "no_longer_member"> {
  // Read now, not when the run started: it may have been weeks.
  if (!(await findMembership(db_, tenant.userId, tenant.orgId))) return "no_longer_member";
  const zone = (await getCompanySettings(tenant))?.time_zone ?? "UTC";
  return forTenant(
    tenant,
    async (db) => {
      // Locked, so an approval or delivery can't slip between the check and the insert.
      const due = await db.query(
        `SELECT 1 FROM purchase_orders
         WHERE org_id = $1 AND po_number = $2 AND CASE $3
           WHEN 'approval' THEN status = 'draft'
           ELSE status IN ('approved', 'sent', 'partly_received') AND expected_date < (now() AT TIME ZONE $4)::date END
         FOR UPDATE`,
        [tenant.orgId, poNumber, kind, zone],
      );
      if (due.rows.length === 0) return "not_due";
      await db.query(
        "INSERT INTO purchase_order_reminders (org_id, po_number, kind, level) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
        [tenant.orgId, poNumber, kind, level],
      );
      return "raised";
    },
    { write: true },
  );
}

/** In the transaction that moved the order: closes the reminders its new status makes stale. */
export async function resolveReminders(db: Db, orgId: string, poNumber: number, status: PoStatus): Promise<void> {
  const kinds: ReminderKind[] =
    status === "received" || status === "cancelled" ? ["approval", "delivery"] : status === "draft" ? [] : ["approval"];
  if (kinds.length === 0) return;
  await db.query(
    `UPDATE purchase_order_reminders SET resolved_at = now()
     WHERE org_id = $1 AND po_number = $2 AND kind = ANY($3::text[]) AND resolved_at IS NULL`,
    [orgId, poNumber, kinds],
  );
}
