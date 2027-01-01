import * as z from "zod";
import { getCompanySettings } from "../company/settings";
import { forTenant } from "../db/client";
import type { TenantContext } from "../tenant/context";

// The data behind the two screens that no single list gives: the reorder form
// (what each supplier sells) and the dashboard (the company's stockroom at a
// glance).

/** The most supplier-and-product rows the reorder form is given. */
export const MAX_FORM_ROWS = 300;
const MAX_ATTENTION = 15;
const WEEKS = 8;

// Units of product p on orders nobody has approved yet. They aren't "on order",
// but suggesting them again would order them twice.
const ON_DRAFT = `
  (SELECT coalesce(sum(dl.quantity), 0)::int FROM purchase_order_lines dl
    JOIN purchase_orders d ON d.org_id = dl.org_id AND d.po_number = dl.po_number
   WHERE dl.org_id = p.org_id AND dl.product_id = p.product_id AND d.status = 'draft')`;

export const ReorderOptions = z.object({
  currency: z.string().nullable().describe("Null until a manager sets it; orders need it."),
  suppliers: z.array(
    z.object({
      name: z.string(),
      lead_time_days: z.number().int(),
      products: z.array(
        z.object({
          sku: z.string(),
          name: z.string(),
          unit: z.string(),
          unit_cost: z.number(),
          min_order_quantity: z.number().int(),
          preferred: z.boolean(),
          on_hand: z.number().int(),
          on_order: z.number().int(),
          on_draft: z.number().int().describe("On draft orders still waiting for approval."),
          reorder_point: z.number().int(),
          reorder_quantity: z.number().int(),
        }),
      ),
    }),
  ),
  more: z.boolean().describe("True when some supplier prices were left out."),
});
export type ReorderOptions = z.infer<typeof ReorderOptions>;

type FormRow = { supplier: string; lead_time_days: number } & ReorderOptions["suppliers"][number]["products"][number];

/** Every supplier with the products they have a price for. `first` puts that supplier at the top, so it is never cut off. */
export async function reorderOptions(ctx: TenantContext, first?: string): Promise<ReorderOptions> {
  const settings = await getCompanySettings(ctx);
  return forTenant(ctx, async (db) => {
    const { rows } = await db.query<FormRow>(
      `SELECT s.name AS supplier, s.lead_time_days, p.sku, p.name, p.unit, sp.unit_cost::float8 AS unit_cost,
              sp.min_order_quantity, sp.preferred, l.on_hand, l.on_order, ${ON_DRAFT} AS on_draft, p.reorder_point, p.reorder_quantity
       FROM supplier_products sp
       JOIN suppliers s ON s.org_id = sp.org_id AND s.supplier_id = sp.supplier_id
       JOIN products p ON p.org_id = sp.org_id AND p.product_id = sp.product_id
       JOIN stock_levels l ON l.org_id = p.org_id AND l.product_id = p.product_id
       WHERE sp.org_id = $1 AND NOT p.archived
       ORDER BY (lower(s.name) = lower($2)) DESC, lower(s.name), p.sku
       LIMIT $3`,
      [ctx.orgId, first ?? "", MAX_FORM_ROWS + 1],
    );
    const suppliers = new Map<string, ReorderOptions["suppliers"][number]>();
    for (const { supplier, lead_time_days, ...product } of rows.slice(0, MAX_FORM_ROWS)) {
      const entry = suppliers.get(supplier) ?? { name: supplier, lead_time_days, products: [] };
      entry.products.push(product);
      suppliers.set(supplier, entry);
    }
    return { currency: settings?.currency ?? null, suppliers: [...suppliers.values()], more: rows.length > MAX_FORM_ROWS };
  });
}

export const Dashboard = z.object({
  currency: z.string().nullable(),
  stock_value: z.number().describe("Stock on hand at the preferred (or cheapest) supplier's price."),
  unpriced_products: z.number().int().describe("Products in stock with no supplier price, so not in stock_value."),
  low_products: z.number().int(),
  awaiting_approval: z.number().int().describe("Draft orders."),
  open_orders: z.number().int().describe("Approved or sent orders not yet fully delivered."),
  overdue_orders: z.number().int(),
  movement: z.array(
    z.object({ week_start: z.string(), units_in: z.number().int(), units_out: z.number().int() }),
  ).describe("Receipts and issues per week, oldest first. Count adjustments are left out."),
  attention: z.array(
    z.object({
      kind: z.enum(["overdue", "approval", "low"]),
      po_number: z.number().int().nullable(),
      sku: z.string().nullable(),
      title: z.string(),
      detail: z.string(),
    }),
  ),
  more_attention: z.number().int().describe("Items beyond the ones listed."),
});
export type Dashboard = z.infer<typeof Dashboard>;

export async function inventoryDashboard(ctx: TenantContext): Promise<Dashboard> {
  const settings = await getCompanySettings(ctx);
  const zone = settings?.time_zone ?? "UTC";
  return forTenant(ctx, async (db) => {
    const stock = await db.query<{ stock_value: number; unpriced_products: number; low_products: number }>(
      `SELECT coalesce(sum(l.on_hand * c.unit_cost), 0)::float8 AS stock_value,
              count(*) FILTER (WHERE c.unit_cost IS NULL AND l.on_hand > 0)::int AS unpriced_products,
              count(*) FILTER (WHERE l.on_hand <= p.reorder_point)::int AS low_products
       FROM products p
       JOIN stock_levels l ON l.org_id = p.org_id AND l.product_id = p.product_id
       LEFT JOIN LATERAL (
         SELECT unit_cost FROM supplier_products sp WHERE sp.org_id = p.org_id AND sp.product_id = p.product_id
         ORDER BY preferred DESC, unit_cost LIMIT 1
       ) c ON true
       WHERE p.org_id = $1 AND NOT p.archived`,
      [ctx.orgId],
    );

    const orders = await db.query<{ po_number: number; status: string; supplier: string; expected_date: string; days_late: number; age: number; reminder: "reminded" | "escalated" | null }>(
      `SELECT o.po_number, o.status, s.name AS supplier, o.expected_date::text AS expected_date,
              ((now() AT TIME ZONE $2)::date - o.expected_date) AS days_late,
              ((now() AT TIME ZONE $2)::date - (o.created_at AT TIME ZONE $2)::date) AS age,
              (SELECT CASE WHEN bool_or(r.level = 'escalation') THEN 'escalated' WHEN count(*) > 0 THEN 'reminded' END
                 FROM purchase_order_reminders r
                WHERE r.org_id = o.org_id AND r.po_number = o.po_number AND r.resolved_at IS NULL) AS reminder
       FROM purchase_orders o
       JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id
       WHERE o.org_id = $1 AND o.status IN ('draft', 'approved', 'sent', 'partly_received')
       ORDER BY o.expected_date, o.po_number`,
      [ctx.orgId, zone],
    );
    const drafts = orders.rows.filter((o) => o.status === "draft");
    const open = orders.rows.filter((o) => o.status !== "draft");
    const late = open.filter((o) => o.days_late > 0);

    // Low with nothing on the way or drafted: these need an order.
    const low = await db.query<{ sku: string; name: string; on_hand: number; reorder_point: number }>(
      `SELECT p.sku, p.name, l.on_hand, p.reorder_point
       FROM products p JOIN stock_levels l ON l.org_id = p.org_id AND l.product_id = p.product_id
       WHERE p.org_id = $1 AND NOT p.archived AND l.on_hand <= p.reorder_point AND l.on_order = 0 AND ${ON_DRAFT} = 0
       ORDER BY l.on_hand - p.reorder_point, p.sku`,
      [ctx.orgId],
    );

    const movement = await db.query<Dashboard["movement"][number]>(
      `SELECT w.week::date::text AS week_start,
              coalesce(sum(m.quantity) FILTER (WHERE m.kind = 'receipt'), 0)::int AS units_in,
              coalesce(-sum(m.quantity) FILTER (WHERE m.kind = 'issue'), 0)::int AS units_out
       FROM generate_series(
              date_trunc('week', now() AT TIME ZONE $2) - make_interval(weeks => $3 - 1),
              date_trunc('week', now() AT TIME ZONE $2),
              interval '1 week') AS w(week)
       LEFT JOIN stock_movements m ON m.org_id = $1 AND date_trunc('week', m.created_at AT TIME ZONE $2) = w.week
       GROUP BY w.week
       ORDER BY w.week`,
      [ctx.orgId, zone, WEEKS],
    );

    const attention: Dashboard["attention"] = [
      ...late.map((o) => ({
        kind: "overdue" as const,
        po_number: o.po_number,
        sku: null,
        title: `PO ${o.po_number} · ${o.supplier}`,
        detail: `Expected ${o.expected_date}, ${o.days_late} day(s) late${o.reminder ? ` · ${o.reminder}` : ""}`,
      })),
      ...drafts.map((o) => ({
        kind: "approval" as const,
        po_number: o.po_number,
        sku: null,
        title: `PO ${o.po_number} · ${o.supplier}`,
        detail:
          (o.age > 0 ? `Waiting ${o.age} day(s) for approval` : "Waiting for approval since today") + (o.reminder ? ` · ${o.reminder}` : ""),
      })),
      ...low.rows.map((p) => ({
        kind: "low" as const,
        po_number: null,
        sku: p.sku,
        title: `${p.sku} · ${p.name}`,
        detail: `${p.on_hand} on hand, reorder at ${p.reorder_point}, nothing on order`,
      })),
    ];

    return {
      currency: settings?.currency ?? null,
      ...stock.rows[0]!,
      awaiting_approval: drafts.length,
      open_orders: open.length,
      overdue_orders: late.length,
      movement: movement.rows,
      attention: attention.slice(0, MAX_ATTENTION),
      more_attention: Math.max(attention.length - MAX_ATTENTION, 0),
    };
  });
}
