import type { Db } from "../db/client";
import type { TenantContext } from "../tenant/context";
import type { ReportPeriod } from "./period";
import { type Names, type PageTotals, SalesReport } from "./totals";

// Every query the sales reports use (migrations 0015 and 0016). All of them run inside
// forTenant, so row-level security keeps them to one company, and every one
// also names org_id itself.
//
// Each UPDATE says which status it expects. That's what makes it safe to
// repeat: once a report has moved on, an old or repeated step matches no row.
// Each one also sets updated_at, which a task reports as its last change (step 14).

export type ReportStatus =
  | "queued"
  | "awaiting_confirmation"
  | "running"
  | "awaiting_approval"
  | "published"
  | "refused"
  | "expired"
  | "cancelled"
  | "failed";
export type ReportRecord = { created_at: Date; status: ReportStatus; created_by: string; period_from: string; period_to: string };

export type ActiveReport = { report_id: string; status: ReportStatus };

/**
 * Records a new report as queued, before its Workflow run is created, and
 * returns null. If this person already has an unfinished report for the same
 * year, records nothing and returns that one. The unique index
 * sales_reports_one_active decides, so two calls at once can't both record one.
 */
export async function recordReport(
  db: Db,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  reportId: string,
  period: ReportPeriod,
): Promise<ActiveReport | null> {
  const { rowCount } = await db.query(
    `INSERT INTO sales_reports (org_id, report_id, created_by, period_from, period_to) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id, created_by, period_from, period_to)
       WHERE status IN ('queued', 'awaiting_confirmation', 'running', 'awaiting_approval') DO NOTHING`,
    [tenant.orgId, reportId, tenant.userId, period.from, period.to],
  );
  if (rowCount === 1) return null;
  const { rows } = await db.query<ActiveReport>(
    `SELECT report_id::text, status FROM sales_reports
     WHERE org_id = $1 AND created_by = $2 AND period_from = $3 AND period_to = $4
       AND status IN ('queued', 'awaiting_confirmation', 'running', 'awaiting_approval')`,
    [tenant.orgId, tenant.userId, period.from, period.to],
  );
  // It finished between the two queries: rare, and trying again is safe.
  if (!rows[0]) throw new Error("The unfinished report finished just now.");
  return rows[0];
}

/** The report, if this company has one with this ID. Dates come back as text, so no time zone can shift them. */
export async function findReport(db: Db, orgId: string, reportId: string): Promise<ReportRecord | null> {
  const { rows } = await db.query<ReportRecord>(
    `SELECT status, created_by, to_char(period_from, 'YYYY-MM-DD') AS period_from, to_char(period_to, 'YYYY-MM-DD') AS period_to, created_at
     FROM sales_reports WHERE org_id = $1 AND report_id = $2`,
    [orgId, reportId],
  );
  return rows[0] ?? null;
}

/** How many orders the period has: what a long report would read. */
export async function countOrders(db: Db, orgId: string, period: ReportPeriod): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_date BETWEEN $2::date AND $3::date",
    [orgId, period.from, period.to],
  );
  return rows[0]?.n ?? 0;
}

/** A long report has been counted, and now waits for its starter to confirm it. */
export async function markAwaitingConfirmation(db: Db, orgId: string, reportId: string, orders: number): Promise<void> {
  await db.query(
    `UPDATE sales_reports SET status = 'awaiting_confirmation', current_step = 'wait for confirmation', orders_to_read = $3, updated_at = now()
     WHERE org_id = $1 AND report_id = $2 AND status = 'queued'`,
    [orgId, reportId, orders],
  );
}

/** Its starter confirmed it: on to reading the orders. */
export async function markConfirmed(db: Db, orgId: string, reportId: string): Promise<void> {
  await db.query(
    `UPDATE sales_reports SET status = 'running', current_step = 'read orders', updated_at = now()
     WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_confirmation'`,
    [orgId, reportId],
  );
}

/**
 * Cancels a report that isn't saved yet, for the person who started it. False
 * if there was nothing left to cancel. A saved report is never touched: its
 * task is completed, and its run is waiting for an admin.
 */
export async function cancelReport(db: Db, tenant: Pick<TenantContext, "orgId" | "userId">, reportId: string, reason: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE sales_reports SET status = 'cancelled', status_reason = $4, current_step = NULL, finished_at = now(), updated_at = now()
     WHERE org_id = $1 AND created_by = $2 AND report_id = $3 AND status IN ('queued', 'awaiting_confirmation', 'running')`,
    [tenant.orgId, tenant.userId, reportId, reason],
  );
  return rowCount === 1;
}

export async function markRunning(db: Db, orgId: string, reportId: string): Promise<void> {
  await db.query(
    `UPDATE sales_reports SET status = 'running', current_step = 'read orders', updated_at = now()
     WHERE org_id = $1 AND report_id = $2 AND status = 'queued'`,
    [orgId, reportId],
  );
}

/**
 * Page `page` has been read. The count is set, not added to, so a repeat changes
 * nothing, and `pages_read <= page` stops a slow first attempt that finishes
 * after a later page from turning the count back. After the last page the next
 * thing to wait for is the save: adding up the pages takes no time to speak of.
 */
export async function markPageRead(db: Db, orgId: string, reportId: string, page: number, last: boolean): Promise<void> {
  await db.query(
    `UPDATE sales_reports SET pages_read = $3, current_step = $4, updated_at = now()
     WHERE org_id = $1 AND report_id = $2 AND status = 'running' AND pages_read <= $3`,
    [orgId, reportId, page, last ? "save report" : "read orders"],
  );
}

/**
 * Why a report failed (migration 0016): too_many_orders is an answer, the
 * report can't be made; run_stopped means the job itself broke.
 */
export type FailureKind = "too_many_orders" | "run_stopped";

/** Ends an unfinished report. A finished one keeps how it ended. `failure` goes with "failed", and only with it. */
export async function endReport(
  db: Db,
  orgId: string,
  reportId: string,
  status: "refused" | "expired" | "cancelled" | "failed",
  reason: string,
  failure: FailureKind | null = null,
): Promise<void> {
  await db.query(
    `UPDATE sales_reports SET status = $3, status_reason = $4, failure_kind = $5, current_step = NULL, finished_at = now(), updated_at = now()
     WHERE org_id = $1 AND report_id = $2 AND status IN ('queued', 'awaiting_confirmation', 'running', 'awaiting_approval')`,
    [orgId, reportId, status, reason, failure],
  );
}

/** Saves the finished report. False if it wasn't running, so nothing was written. */
export async function saveReport(db: Db, orgId: string, reportId: string, report: SalesReport): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE sales_reports
     SET report = $3::jsonb, saved_at = now(), status = 'awaiting_approval', current_step = 'wait for approval', updated_at = now()
     WHERE org_id = $1 AND report_id = $2 AND status = 'running'`,
    [orgId, reportId, JSON.stringify(report)],
  );
  return rowCount === 1;
}

/** Publishes a report that's waiting for approval. Any other report is left as it is. */
export async function publishReport(db: Db, orgId: string, reportId: string, approvedBy: string): Promise<void> {
  await db.query(
    `UPDATE sales_reports SET status = 'published', approved_by = $3, current_step = NULL, finished_at = now(), updated_at = now()
     WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_approval'`,
    [orgId, reportId, approvedBy],
  );
}

// ---- What get_report_status reads ----

export type VisibleReport = {
  report_id: string;
  status: ReportStatus;
  current_step: string | null;
  pages_read: number;
  /** For a report of more than a year: how many orders it covers. */
  orders_to_read: number | null;
  period_from: string;
  period_to: string;
  status_reason: string | null;
  started_by_you: boolean;
  created_at: Date;
  saved_at: Date | null;
  finished_at: Date | null;
  /** Only while it's waiting for approval or once it's published. */
  report: SalesReport | null;
};

/**
 * The reports this person may see, their own first, then the newest: the ones
 * they started, every published one, and for an admin (who may have to
 * approve it) every other one too. Always this company's only: org_id and
 * row-level security both say so.
 */
export async function visibleReports(
  db: Db,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  isAdmin: boolean,
  reportId: string | null,
  limit: number,
): Promise<VisibleReport[]> {
  const { rows } = await db.query<VisibleReport>(
    `SELECT report_id::text, status, current_step, pages_read, orders_to_read, status_reason, created_at, saved_at, finished_at,
            to_char(period_from, 'YYYY-MM-DD') AS period_from, to_char(period_to, 'YYYY-MM-DD') AS period_to,
            created_by = $2 AS started_by_you,
            CASE WHEN status IN ('awaiting_approval', 'published') THEN report END AS report
     FROM sales_reports
     WHERE org_id = $1 AND (created_by = $2 OR status = 'published' OR $3::boolean)
       AND ($4::uuid IS NULL OR report_id = $4::uuid)
     ORDER BY (created_by = $2) DESC, created_at DESC, report_id
     LIMIT $5`,
    [tenant.orgId, tenant.userId, isAdmin, reportId, limit],
  );
  return rows.map((row) => ({ ...row, report: row.report === null ? null : SalesReport.parse(row.report) }));
}

// ---- What a task reads (step 14) ----

export type TaskReport = {
  report_id: string;
  status: ReportStatus;
  current_step: string | null;
  pages_read: number;
  orders_to_read: number | null;
  period_from: string;
  period_to: string;
  status_reason: string | null;
  failure_kind: FailureKind | null;
  created_at: Date;
  updated_at: Date;
  saved_at: Date | null;
  finished_at: Date | null;
  report: SalesReport | null;
};

/**
 * The report behind a task, only for the person who started it: not for a
 * colleague, and not for an admin, who has get_report_status.
 *
 * Unlike visibleReports, it returns a saved report whatever happened to it
 * later. The task was completed when the report was saved, and a completed
 * task must keep its result even if nobody approves the report for the company.
 */
export async function reportForTask(db: Db, tenant: Pick<TenantContext, "orgId" | "userId">, reportId: string): Promise<TaskReport | null> {
  const { rows } = await db.query<TaskReport>(
    `SELECT report_id::text, status, current_step, pages_read, orders_to_read, status_reason, failure_kind, report,
            created_at, updated_at, saved_at, finished_at,
            to_char(period_from, 'YYYY-MM-DD') AS period_from, to_char(period_to, 'YYYY-MM-DD') AS period_to
     FROM sales_reports WHERE org_id = $1 AND created_by = $2 AND report_id = $3::uuid`,
    [tenant.orgId, tenant.userId, reportId],
  );
  const row = rows[0];
  return row ? { ...row, report: row.report === null ? null : SalesReport.parse(row.report) } : null;
}

// ---- Reading the sales ----

/** The last order of a page: the next page starts after it. */
export type PageCursor = { date: string; orderId: string };
export type OrdersPage = { totals: PageTotals; next: PageCursor | null };

/**
 * One page of the period's orders, oldest first, already added up.
 *
 * A page is `limit` whole orders, found by where the last page stopped (the
 * date and number of its last order) and not by an OFFSET, so an order added
 * meanwhile can't shift the pages and make one be read twice or skipped.
 *
 * Postgres does the adding up, so a page of 1,000 orders comes back as a few
 * short lists and the step needs very little CPU time in the Worker. The
 * amounts match get_sales_summary: quantity times the price the order paid.
 */
export async function readOrdersPage(
  db: Db,
  orgId: string,
  period: ReportPeriod,
  after: PageCursor | null,
  limit: number,
): Promise<OrdersPage> {
  const totals = (key: string) => `
    (SELECT coalesce(json_agg(json_build_object('key', g.key, 'orders', g.orders, 'units', g.units, 'paisa', g.paisa) ORDER BY g.key), '[]')
     FROM (SELECT ${key} AS key, count(DISTINCT order_id)::int AS orders, sum(quantity)::int AS units, sum(paisa)::bigint AS paisa
           FROM lines GROUP BY 1) AS g)`;
  const { rows } = await db.query<PageTotals & { found: number; last: PageCursor | null }>(
    `WITH page AS (
       SELECT order_id, order_date, customer_id FROM orders
       WHERE org_id = $1 AND order_date BETWEEN $2::date AND $3::date
         AND ($4::date IS NULL OR (order_date, order_id) > ($4::date, $5::text))
       ORDER BY order_date, order_id
       LIMIT $6
     ),
     lines AS (
       SELECT p.order_id, p.order_date, p.customer_id, i.product_id, i.quantity, i.quantity * i.unit_price * 100 AS paisa
       FROM page AS p JOIN order_items AS i ON i.org_id = $1 AND i.order_id = p.order_id
     )
     SELECT (SELECT count(*)::int FROM page) AS found,
            (SELECT json_build_object('date', to_char(order_date, 'YYYY-MM-DD'), 'orderId', order_id)
             FROM page ORDER BY order_date DESC, order_id DESC LIMIT 1) AS last,
            ${totals("to_char(order_date, 'YYYY-MM')")} AS months,
            ${totals("product_id::text")} AS products,
            ${totals("customer_id::text")} AS customers`,
    [orgId, period.from, period.to, after?.date ?? null, after?.orderId ?? null, limit],
  );
  const row = rows[0];
  if (!row) throw new Error("The orders page query returned no row.");
  const { months, products, customers } = row;
  // A page that isn't full is the last one.
  return { totals: { months, products, customers }, next: row.found === limit ? row.last : null };
}

/** The names the report shows, for these IDs: products with their category, customers with their city. */
export async function reportNames(db: Db, orgId: string, productIds: string[], customerIds: string[]): Promise<{ products: Names; customers: Names }> {
  type Row = { id: string; name: string; detail: string };
  const toNames = (rows: Row[]): Names => new Map(rows.map((r) => [r.id, { name: r.name, detail: r.detail }]));
  const products = await db.query<Row>(
    `SELECT p.product_id::text AS id, p.name, c.name AS detail
     FROM products AS p JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1 AND p.product_id = ANY($2::bigint[])`,
    [orgId, productIds],
  );
  const customers = await db.query<Row>(
    "SELECT customer_id::text AS id, name, city AS detail FROM customers WHERE org_id = $1 AND customer_id = ANY($2::bigint[])",
    [orgId, customerIds],
  );
  return { products: toNames(products.rows), customers: toNames(customers.rows) };
}
