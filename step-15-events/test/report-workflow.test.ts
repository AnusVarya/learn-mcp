import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoCompany } from "../scripts/seed-demo";
import { forTenant } from "../src/db/client";
import type { ReportPeriod } from "../src/reports/period";
import { failReport, readPage, type ReportParams, saveFinishedReport, startReport } from "../src/reports/steps";
import { type OrdersPage, type PageCursor, readOrdersPage, recordReport } from "../src/reports/store";
import { computeTotals, type PageTotals, SalesReport } from "../src/reports/totals";
import { GROUP_BYS, salesSummary } from "../src/sales/summary";
import type { TenantContext } from "../src/tenant/context";
import { tenantEnvelope } from "../src/tenant/keys";
import { asOwnerFor, inRolledBackTransaction, setTenant, sqlErrorCode } from "./pg";
import { addMember, type Company, removeMember } from "./report-helpers";

// The generate_sales_report Workflow (step 13): whole runs through the real
// SALES_REPORTS binding, and each step on its own, run twice, the way
// Cloudflare may run it. The sample data is one year: 175 orders from
// December 2025 to November 2026.

const run = crypto.randomUUID().slice(0, 8);
const PERIOD: ReportPeriod = { from: "2025-12-01", to: "2026-11-30" };

const shared: Company = { orgId: `report-${run}`, tier: "shared", database: "shared" };
const other: Company = { orgId: `report-o-${run}`, tier: "shared", database: "shared" };
const dedicated: Company = { orgId: `report-d-${run}`, tier: "dedicated", database: "enterprise" };

beforeAll(async () => {
  await asOwnerFor(shared.orgId, (db) => copyDemoCompany(db, shared.orgId));
  await asOwnerFor(dedicated.orgId, (db) => copyDemoCompany(db, dedicated.orgId), "enterprise");
  await asOwnerFor(dedicated.orgId, (db) =>
    db.query("INSERT INTO public.tenants (org_id, tier, database_binding, reason) VALUES ($1, 'dedicated', 'HYPERDRIVE_ENTERPRISE', 'Report tests')", [
      dedicated.orgId,
    ]),
  );
});

/** Records a report for this person, as start_sales_report will, and returns what its run is given. */
async function newReport(who: TenantContext): Promise<ReportParams> {
  const reportId = crypto.randomUUID();
  await forTenant(who, (db) => recordReport(db, who, reportId, PERIOD), { write: true });
  return { tenant: tenantEnvelope(who), reportId };
}
const create = (params: ReportParams) => env.SALES_REPORTS.create({ id: params.reportId, params });

type Row = { status: string; current_step: string | null; pages_read: number; status_reason: string | null; saved_at: Date | null; report: unknown };
const reportRow = (company: Company, reportId: string, database = company.database) =>
  asOwnerFor(
    company.orgId,
    async (db) =>
      (
        await db.query<Row>(
          "SELECT status, current_step, pages_read, status_reason, saved_at, report FROM sales_reports WHERE org_id = $1 AND report_id = $2",
          [company.orgId, reportId],
        )
      ).rows[0],
    database,
  );

describe("a whole run", () => {
  it("saves a report that agrees with get_sales_summary, and waits for approval", async () => {
    const who = await addMember(shared);
    const params = await newReport(who);
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, params.reportId);
    await create(params);
    expect(await instance.waitForStepResult({ name: "save report" })).toBe("awaiting_approval");

    const row = await reportRow(shared, params.reportId);
    expect(row).toMatchObject({ status: "awaiting_approval", current_step: "wait for approval", pages_read: 1, status_reason: null });
    const report = SalesReport.parse(row!.report);
    expect(report.total).toMatchObject({ orders: 175, revenue: 3_960_040 });

    const sections = { month: report.by_month, product: report.by_product.top, customer: report.by_customer.top };
    for (const groupBy of GROUP_BYS) {
      const summary = await forTenant(who, (db) => salesSummary(db, who.orgId, groupBy, PERIOD.from, PERIOD.to, 50));
      expect(report.total).toEqual({ orders: summary.total.orders, units: summary.total.units, revenue: summary.total.revenue });
      const ours = sections[groupBy].map((g) => ["month" in g ? g.month : g.name, g.orders, g.units, g.revenue]);
      const theirs = summary.groups.map((g) => [g.group, g.orders, g.units, g.revenue]);
      expect(ours.sort(), groupBy).toEqual(theirs.sort());
    }
  });

  it("retries a step that fails, and still makes one correct report", async () => {
    const params = await newReport(await addMember(shared));
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, params.reportId);
    await instance.modify(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read orders page 1" }, new Error("Neon is away"), 2);
      await m.mockStepError({ name: "save report" }, new Error("Neon is away"), 1);
    });
    await create(params);
    await instance.waitForStepResult({ name: "save report" });
    const row = await reportRow(shared, params.reportId);
    expect(row).toMatchObject({ status: "awaiting_approval", pages_read: 1 });
    expect(SalesReport.parse(row!.report).total).toMatchObject({ orders: 175, revenue: 3_960_040 });
  });

  it("reads page after page, each from where the last one stopped, and adds them up", async () => {
    const params = await newReport(await addMember(shared));
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, params.reportId);
    const page = (n: number, next: PageCursor | null) => ({
      totals: { months: [{ key: "2026-01", orders: n, units: n, paisa: n }], products: [], customers: [] },
      next,
    });
    await instance.modify(async (m) => {
      await m.mockStepResult({ name: "read orders page 1" }, page(1, { date: "2026-01-02", orderId: "SO-1" }));
      await m.mockStepResult({ name: "read orders page 2" }, page(2, null));
      await m.mockStepResult({ name: "save report" }, "awaiting_approval");
    });
    await create(params);
    expect(await instance.waitForStepResult({ name: "compute totals" })).toMatchObject({ total: { orders: 3, units: 3, paisa: 3 } });
  });

  it("marks the report failed when a step runs out of retries", async () => {
    const params = await newReport(await addMember(shared));
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, params.reportId);
    await instance.modify(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read orders page 1" }, new Error("Neon is away"));
    });
    await create(params);
    await instance.waitForStatus("errored");
    const row = await reportRow(shared, params.reportId);
    expect(row).toMatchObject({ status: "failed", current_step: null, report: null });
    expect(row!.status_reason).toMatch(/Start a new report/);
  });

  it("works in a dedicated company's own database, and nowhere else", async () => {
    const params = await newReport(await addMember(dedicated));
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, params.reportId);
    await create(params);
    await instance.waitForStepResult({ name: "save report" });
    expect(await reportRow(dedicated, params.reportId)).toMatchObject({ status: "awaiting_approval" });
    expect(await reportRow(dedicated, params.reportId, "shared")).toBeUndefined();
  });

  it("refuses a run whose ID isn't its report's", async () => {
    const params = await newReport(await addMember(shared));
    const id = crypto.randomUUID();
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, id);
    await env.SALES_REPORTS.create({ id, params });
    await instance.waitForStatus("errored");
    expect(await reportRow(shared, params.reportId)).toMatchObject({ status: "queued" });
  });
});

describe("each step, run twice", () => {
  it("start: changes nothing the second time", async () => {
    const params = await newReport(await addMember(shared));
    const first = await startReport(params);
    const after = await reportRow(shared, params.reportId);
    expect(first).toEqual({ go: true, period: PERIOD });
    expect(await startReport(params)).toEqual(first);
    expect(await reportRow(shared, params.reportId)).toEqual(after);
  });

  it("read orders: gives the same page and counts it once", async () => {
    const params = await newReport(await addMember(shared));
    await startReport(params);
    const first = await readPage(params, PERIOD, 1, null);
    expect(await readPage(params, PERIOD, 1, null)).toEqual(first);
    expect(await reportRow(shared, params.reportId)).toMatchObject({ pages_read: 1 });
    // A slow first attempt of page 1 that finishes after page 2 doesn't turn the count back.
    await readPage(params, PERIOD, 2, null);
    await readPage(params, PERIOD, 1, null);
    expect(await reportRow(shared, params.reportId)).toMatchObject({ pages_read: 2 });
  });

  it("save report: saves once, and answers the same the second time", async () => {
    const params = await newReport(await addMember(shared));
    await startReport(params);
    const totals = computeTotals(PERIOD, [(await readPage(params, PERIOD, 1, null)).totals]);
    expect(await saveFinishedReport(params, totals)).toBe("awaiting_approval");
    const saved = await reportRow(shared, params.reportId);
    expect(await saveFinishedReport(params, totals)).toBe("awaiting_approval");
    expect(await reportRow(shared, params.reportId)).toEqual(saved); // the same saved_at too: not written again
  });

  it("mark failed: keeps the first reason, and never undoes a finished report", async () => {
    const params = await newReport(await addMember(shared));
    await failReport(params, "first", "run_stopped");
    await failReport(params, "second", "run_stopped");
    expect(await reportRow(shared, params.reportId)).toMatchObject({ status: "failed", status_reason: "first" });
  });
});

describe("reading in pages", () => {
  it("gives the same totals however small the pages are, with no order missed or read twice", async () => {
    const who = await addMember(shared);
    const readAll = async (size: number) => {
      const pages: PageTotals[] = [];
      let after: PageCursor | null = null;
      do {
        const from: PageCursor | null = after;
        const page: OrdersPage = await forTenant(who, (db) => readOrdersPage(db, who.orgId, PERIOD, from, size));
        pages.push(page.totals);
        after = page.next;
      } while (after);
      return pages;
    };
    const one = await readAll(1_000);
    const many = await readAll(40);
    expect(one).toHaveLength(1);
    expect(many).toHaveLength(5); // 40 + 40 + 40 + 40 + 15
    expect(computeTotals(PERIOD, many)).toEqual(computeTotals(PERIOD, one));
    // 175 is exactly 7 x 25: the last full page is followed by an empty one.
    expect(computeTotals(PERIOD, await readAll(25))).toEqual(computeTotals(PERIOD, one));
  });
});

describe("whose report it is", () => {
  it("refuses the report when the person who started it is removed before it starts", async () => {
    const who = await addMember(shared);
    const params = await newReport(who);
    await removeMember(who);
    expect(await startReport(params)).toEqual({ go: false, outcome: "refused" });
    expect(await reportRow(shared, params.reportId)).toMatchObject({ status: "refused", report: null });
  });

  it("doesn't save the report when they are removed halfway", async () => {
    const who = await addMember(shared);
    const params = await newReport(who);
    await startReport(params);
    const totals = computeTotals(PERIOD, [(await readPage(params, PERIOD, 1, null)).totals]);
    await removeMember(who);
    expect(await saveFinishedReport(params, totals)).toBe("refused");
    const row = await reportRow(shared, params.reportId);
    expect(row).toMatchObject({ status: "refused", report: null });
    expect(row!.status_reason).toMatch(/no longer a member/);
  });

  it("finds nothing for another company, or for another person in the same one", async () => {
    const params = await newReport(await addMember(shared));
    const outsider = await addMember(other);
    const colleague = await addMember(shared);
    for (const who of [outsider, colleague]) {
      expect(await startReport({ ...params, tenant: tenantEnvelope(who) })).toEqual({ go: false, outcome: "not_found" });
    }
    expect(await reportRow(shared, params.reportId)).toMatchObject({ status: "queued" });
  });

  it("lets a person have one unfinished report per year", async () => {
    const who = await addMember(shared);
    const first = await newReport(who);
    // The second is told about the first instead of being recorded.
    const again = await forTenant(who, (db) => recordReport(db, who, crypto.randomUUID(), PERIOD), { write: true });
    expect(again).toEqual({ report_id: first.reportId, status: "queued" });
    await failReport(first, "done with", "run_stopped");
    await newReport(who); // finished, so a new one is fine
  });

  it("doesn't let the Worker's role change whose report it is, which year it covers, or delete it", async () => {
    await inRolledBackTransaction(async (db) => {
      await setTenant(db, shared.orgId);
      for (const sql of [
        "UPDATE sales_reports SET created_by = 'someone-else'",
        "UPDATE sales_reports SET period_from = '2020-01-01'",
        "DELETE FROM sales_reports",
        "TRUNCATE sales_reports",
      ]) {
        expect(await sqlErrorCode(db, sql), sql).toBe("42501");
      }
    }, "connector");
  });
});
