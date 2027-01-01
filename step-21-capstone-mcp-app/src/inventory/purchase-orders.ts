import * as z from "zod";
import { getCompanySettings } from "../company/settings";
import { type Db, forTenant } from "../db/client";
import type { TenantContext } from "../tenant/context";
import { findProduct, findSupplier } from "./common";
import { Refusal } from "./refusal";
import { resolveReminders } from "./reminders";

export const PO_STATUSES = ["draft", "approved", "sent", "partly_received", "received", "cancelled"] as const;
export type PoStatus = (typeof PO_STATUSES)[number];

export const PurchaseOrderSummary = z.object({
  po_number: z.number().int(),
  supplier: z.string(),
  status: z.enum(PO_STATUSES).describe("draft means waiting for a manager's approval."),
  expected_date: z.string(),
  overdue: z.boolean().describe("Past its expected date (in the company's time zone) and not all received."),
  total: z.number().describe("In the company's currency."),
});

export const PurchaseOrder = PurchaseOrderSummary.extend({
  currency: z.string().nullable(),
  notes: z.string().nullable(),
  cancel_reason: z.string().nullable(),
  self_approved: z.boolean().describe("True when the person who made the order also approved it."),
  created_at: z.string(),
  approved_at: z.string().nullable(),
  sent_at: z.string().nullable(),
  reminders: z
    .array(z.object({ kind: z.enum(["approval", "delivery"]), level: z.enum(["reminder", "escalation"]), raised_at: z.string() }))
    .describe("Raised because nobody acted in time, and not yet dealt with."),
  lines: z.array(
    z.object({
      sku: z.string(),
      name: z.string(),
      quantity: z.number().int(),
      received: z.number().int(),
      unit_cost: z.number(),
    }),
  ),
});
export type PurchaseOrder = z.infer<typeof PurchaseOrder>;

const iso = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

// $1 is the company, $2 its time zone (UTC until a manager sets one).
const SUMMARY_COLUMNS = `
  o.po_number, s.name AS supplier, o.status, o.expected_date::text AS expected_date,
  (o.status IN ('approved', 'sent', 'partly_received') AND o.expected_date < (now() AT TIME ZONE $2)::date) AS overdue,
  (SELECT coalesce(sum(l.quantity * l.unit_cost), 0)::float8 FROM purchase_order_lines l
    WHERE l.org_id = o.org_id AND l.po_number = o.po_number) AS total`;

const FROM_ORDERS = `
  FROM purchase_orders o
  JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id
  WHERE o.org_id = $1`;

export async function listPurchaseOrders(
  ctx: TenantContext,
  filter: { status?: PoStatus; supplier?: string; overdue_only?: boolean; limit: number; cursor?: number },
) {
  const settings = await getCompanySettings(ctx);
  return forTenant(ctx, async (db) => {
    const { rows } = await db.query<z.infer<typeof PurchaseOrderSummary>>(
      `SELECT * FROM (SELECT ${SUMMARY_COLUMNS} ${FROM_ORDERS}) x
       WHERE ($3::text IS NULL OR x.status = $3)
         AND ($4::text IS NULL OR lower(x.supplier) = lower($4))
         AND (NOT $5::boolean OR x.overdue)
         AND ($6::int IS NULL OR x.po_number < $6)
       ORDER BY x.po_number DESC
       LIMIT $7`,
      [
        ctx.orgId,
        settings?.time_zone ?? "UTC",
        filter.status ?? null,
        filter.supplier ?? null,
        filter.overdue_only === true,
        filter.cursor ?? null,
        filter.limit + 1,
      ],
    );
    const orders = rows.slice(0, filter.limit);
    return { orders, next_cursor: rows.length > filter.limit ? orders.at(-1)!.po_number : null, currency: settings?.currency ?? null };
  });
}

type Settings = Awaited<ReturnType<typeof getCompanySettings>>;

async function readOrder(db: Db, orgId: string, poNumber: number, settings: Settings): Promise<PurchaseOrder> {
  const { rows } = await db.query<Omit<PurchaseOrder, "lines" | "currency" | "reminders">>(
    `SELECT ${SUMMARY_COLUMNS}, o.notes, o.cancel_reason,
            coalesce(o.approved_by = o.created_by, false) AS self_approved,
            ${iso("o.created_at")} AS created_at, ${iso("o.approved_at")} AS approved_at, ${iso("o.sent_at")} AS sent_at
     ${FROM_ORDERS} AND o.po_number = $3`,
    [orgId, settings?.time_zone ?? "UTC", poNumber],
  );
  if (!rows[0]) throw new Refusal(`There's no purchase order ${poNumber}. Use list_purchase_orders to find it.`);
  const lines = await db.query<PurchaseOrder["lines"][number]>(
    `SELECT p.sku, p.name, l.quantity, l.unit_cost::float8 AS unit_cost,
            (SELECT coalesce(sum(m.quantity), 0)::int FROM stock_movements m
              WHERE m.org_id = l.org_id AND m.po_number = l.po_number AND m.product_id = l.product_id) AS received
     FROM purchase_order_lines l
     JOIN products p ON p.org_id = l.org_id AND p.product_id = l.product_id
     WHERE l.org_id = $1 AND l.po_number = $2
     ORDER BY p.sku`,
    [orgId, poNumber],
  );
  const reminders = await db.query<PurchaseOrder["reminders"][number]>(
    `SELECT kind, level, ${iso("raised_at")} AS raised_at FROM purchase_order_reminders
     WHERE org_id = $1 AND po_number = $2 AND resolved_at IS NULL ORDER BY raised_at, level DESC`,
    [orgId, poNumber],
  );
  return { ...rows[0], currency: settings?.currency ?? null, reminders: reminders.rows, lines: lines.rows };
}

export async function getPurchaseOrder(ctx: TenantContext, poNumber: number): Promise<PurchaseOrder> {
  const settings = await getCompanySettings(ctx);
  return forTenant(ctx, (db) => readOrder(db, ctx.orgId, poNumber, settings));
}

export type NewOrder = {
  supplier: string;
  lines: { sku: string; quantity: number }[];
  expected_date?: string;
  notes?: string;
  request_key: string;
};

/** A new draft order, priced from the supplier's prices. The same request_key returns the order it made before. */
export async function createPurchaseOrder(ctx: TenantContext, order: NewOrder) {
  const settings = await getCompanySettings(ctx);
  if (!settings) {
    throw new Refusal(
      "This company has no currency and time zone yet, which an order needs. A manager can set both with update_company_settings.",
    );
  }
  const skus = order.lines.map((l) => l.sku);
  if (new Set(skus).size !== skus.length) throw new Refusal("Each product may appear on one line only. Add the quantities together.");

  return forTenant(
    ctx,
    async (db) => {
      // One order at a time per company, so numbers don't collide and a
      // retried request_key sees the first one. Held until commit.
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 21))", [ctx.orgId]);
      const supplier = await findSupplier(db, ctx.orgId, order.supplier);
      const before = await db.query<{ po_number: number }>(
        "SELECT po_number FROM purchase_orders WHERE org_id = $1 AND request_key = $2",
        [ctx.orgId, order.request_key],
      );
      if (before.rows[0]) {
        const existing = await readOrder(db, ctx.orgId, before.rows[0].po_number, settings);
        const same = (lines: { sku: string; quantity: number }[]) => lines.map((l) => `${l.sku}:${l.quantity}`).sort().join();
        if (existing.supplier !== supplier.name || same(existing.lines) !== same(order.lines)) {
          throw new Refusal("That request_key was already used for a different order. For a new order, send a new request_key.");
        }
        return { ...existing, already_created: true };
      }

      const priced: { productId: string; quantity: number; unitCost: string }[] = [];
      for (const line of order.lines) {
        const product = await findProduct(db, ctx.orgId, line.sku);
        if (product.archived) throw new Refusal(`${product.sku} is archived, so it can't be ordered.`);
        const price = await db.query<{ unit_cost: string; min_order_quantity: number }>(
          "SELECT unit_cost, min_order_quantity FROM supplier_products WHERE org_id = $1 AND supplier_id = $2 AND product_id = $3",
          [ctx.orgId, supplier.supplier_id, product.product_id],
        );
        const found = price.rows[0];
        if (!found) {
          throw new Refusal(
            `${supplier.name} has no price for ${product.sku}. get_product shows who sells it; a manager can add a price with set_supplier_price.`,
          );
        }
        if (line.quantity < found.min_order_quantity) {
          throw new Refusal(`${supplier.name} accepts no fewer than ${found.min_order_quantity} of ${product.sku}.`);
        }
        priced.push({ productId: product.product_id, quantity: line.quantity, unitCost: found.unit_cost });
      }

      const { rows } = await db.query<{ po_number: number }>(
        `INSERT INTO purchase_orders (org_id, po_number, supplier_id, expected_date, notes, request_key, created_by)
         SELECT $1, coalesce(max(po_number), 0) + 1, $2,
                coalesce($3::date, (now() AT TIME ZONE $4)::date + $5::int), $6, $7, $8
         FROM purchase_orders WHERE org_id = $1
         RETURNING po_number`,
        [ctx.orgId, supplier.supplier_id, order.expected_date ?? null, settings.time_zone, supplier.lead_time_days, order.notes ?? null, order.request_key, ctx.userId],
      );
      const poNumber = rows[0]!.po_number;
      for (const line of priced) {
        await db.query(
          "INSERT INTO purchase_order_lines (org_id, po_number, product_id, quantity, unit_cost) VALUES ($1, $2, $3, $4, $5)",
          [ctx.orgId, poNumber, line.productId, line.quantity, line.unitCost],
        );
      }
      return { ...(await readOrder(db, ctx.orgId, poNumber, settings)), already_created: false };
    },
    { write: true },
  );
}

/** The order's status, with its row locked until the transaction ends. */
async function lockOrder(db: Db, orgId: string, poNumber: number): Promise<PoStatus> {
  const { rows } = await db.query<{ status: PoStatus }>(
    "SELECT status FROM purchase_orders WHERE org_id = $1 AND po_number = $2 FOR UPDATE",
    [orgId, poNumber],
  );
  if (!rows[0]) throw new Refusal(`There's no purchase order ${poNumber}. Use list_purchase_orders to find it.`);
  return rows[0].status;
}

export const TRANSITIONS = {
  approve: { from: ["draft"], to: "approved", stamp: "approved_by = $3, approved_at = now()" },
  send: { from: ["approved"], to: "sent", stamp: "sent_by = $3, sent_at = now()" },
  cancel: { from: ["draft", "approved", "sent"], to: "cancelled", stamp: "cancelled_by = $3, cancelled_at = now(), cancel_reason = $4" },
} as const;
export type Transition = keyof typeof TRANSITIONS;

export function wrongStatus(poNumber: number, status: PoStatus, action: Transition): string | null {
  const allowed: readonly PoStatus[] = TRANSITIONS[action].from;
  return allowed.includes(status)
    ? null
    : `Purchase order ${poNumber} is ${status}; only ${allowed.join(" or ")} orders can be ${action === "send" ? "marked sent" : TRANSITIONS[action].to}.`;
}

/** Approves, marks sent or cancels (the caller checks the role). */
export async function moveOrder(ctx: TenantContext, poNumber: number, action: Transition, reason?: string): Promise<PurchaseOrder> {
  const settings = await getCompanySettings(ctx);
  return forTenant(
    ctx,
    async (db) => {
      const refused = wrongStatus(poNumber, await lockOrder(db, ctx.orgId, poNumber), action);
      if (refused) throw new Refusal(refused);
      const { to, stamp } = TRANSITIONS[action];
      await db.query(
        `UPDATE purchase_orders SET status = '${to}', ${stamp} WHERE org_id = $1 AND po_number = $2`,
        action === "cancel" ? [ctx.orgId, poNumber, ctx.userId, reason ?? null] : [ctx.orgId, poNumber, ctx.userId],
      );
      await resolveReminders(db, ctx.orgId, poNumber, to);
      return readOrder(db, ctx.orgId, poNumber, settings);
    },
    { write: true },
  );
}

/** Books a delivery against an order. With no lines, everything still outstanding has arrived. */
export async function receiveOrder(
  ctx: TenantContext,
  input: { po_number: number; lines?: { sku: string; quantity: number }[]; request_key: string },
) {
  const settings = await getCompanySettings(ctx);
  return forTenant(
    ctx,
    async (db) => {
      const status = await lockOrder(db, ctx.orgId, input.po_number);
      const used = await db.query<{ po_number: number | null }>(
        "SELECT po_number FROM stock_movements WHERE org_id = $1 AND request_key = $2 LIMIT 1",
        [ctx.orgId, input.request_key],
      );
      if (used.rows[0]) {
        if (used.rows[0].po_number !== input.po_number) {
          throw new Refusal("That request_key was already used for something else. Send a new request_key.");
        }
        return { ...(await readOrder(db, ctx.orgId, input.po_number, settings)), already_recorded: true };
      }
      if (status !== "approved" && status !== "sent" && status !== "partly_received") {
        throw new Refusal(`Purchase order ${input.po_number} is ${status}, so nothing can be received against it.`);
      }
      const order = await readOrder(db, ctx.orgId, input.po_number, settings);
      const arrived =
        input.lines ?? order.lines.filter((l) => l.received < l.quantity).map((l) => ({ sku: l.sku, quantity: l.quantity - l.received }));
      if (new Set(arrived.map((l) => l.sku)).size !== arrived.length) throw new Refusal("Each product may appear on one line only.");
      for (const line of arrived) {
        const ordered = order.lines.find((l) => l.sku === line.sku);
        if (!ordered) throw new Refusal(`${line.sku} isn't on purchase order ${input.po_number}.`);
        const outstanding = ordered.quantity - ordered.received;
        if (line.quantity > outstanding) {
          throw new Refusal(
            `Only ${outstanding} of ${line.sku} are still due on order ${input.po_number}. ` +
              "Record any extra that arrived separately with record_stock_movement.",
          );
        }
        const product = await findProduct(db, ctx.orgId, line.sku, { lock: true });
        await db.query(
          `INSERT INTO stock_movements (org_id, product_id, kind, quantity, reason, po_number, request_key, created_by)
           VALUES ($1, $2, 'receipt', $3, $4, $5, $6, $7)`,
          [ctx.orgId, product.product_id, line.quantity, `Delivery for purchase order ${input.po_number}`, input.po_number, input.request_key, ctx.userId],
        );
      }
      const after = await readOrder(db, ctx.orgId, input.po_number, settings);
      const next: PoStatus = after.lines.every((l) => l.received >= l.quantity) ? "received" : "partly_received";
      await db.query("UPDATE purchase_orders SET status = $3 WHERE org_id = $1 AND po_number = $2", [ctx.orgId, input.po_number, next]);
      await resolveReminders(db, ctx.orgId, input.po_number, next);
      return { ...(await readOrder(db, ctx.orgId, input.po_number, settings)), already_recorded: false };
    },
    { write: true },
  );
}

