import type { Client as McpClient } from "@modelcontextprotocol/client";
import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyDemoCompany } from "../scripts/seed-demo";
import { forTenant } from "../src/db/client";
import { APPROVAL_EVENT, publishIfAllowed, type ReportParams } from "../src/reports/steps";
import { recordReport } from "../src/reports/store";
import type { TenantContext } from "../src/tenant/context";
import { tenantEnvelope } from "../src/tenant/keys";
import { connect } from "./helpers";
import { asOwnerFor } from "./pg";
import { addMember, type Company, removeMember, setRole } from "./report-helpers";

// Approving and publishing a report (step 13, instruction 5): who may approve,
// and what happens when someone loses the right after approving but before the
// report is published.
//
// Each test builds the approver's tenant context first and changes their
// membership in D1 afterwards. That is the case that matters: approve_report
// saw an admin, and by the time the run acts, they no longer are one.

const id = crypto.randomUUID().slice(0, 8);
const shared: Company = { orgId: `approve-${id}`, tier: "shared", database: "shared" };
const other: Company = { orgId: `approve-o-${id}`, tier: "shared", database: "shared" };
const dedicated: Company = { orgId: `approve-d-${id}`, tier: "dedicated", database: "enterprise" };

beforeAll(async () => {
  await asOwnerFor(shared.orgId, (db) => copyDemoCompany(db, shared.orgId));
  await asOwnerFor(dedicated.orgId, (db) => copyDemoCompany(db, dedicated.orgId), "enterprise");
  await asOwnerFor(dedicated.orgId, (db) =>
    db.query("INSERT INTO public.tenants (org_id, tier, database_binding, reason) VALUES ($1, 'dedicated', 'HYPERDRIVE_ENTERPRISE', 'Approval tests')", [
      dedicated.orgId,
    ]),
  );
});

type ToolResult = { isError?: boolean; content?: unknown; structuredContent?: unknown };
const text = (result: ToolResult) => (result.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n");
const clients: McpClient[] = [];
afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
});
const call = async (who: TenantContext, name: string, run_id: string) => {
  const client = await connect(who);
  clients.push(client);
  return (await client.callTool({ name, arguments: { run_id } })) as ToolResult;
};
const approve = (who: TenantContext, runId: string) => call(who, "approve_report", runId);

type Row = { status: string; status_reason: string | null; approved_by: string | null; current_step: string | null };
const reportRow = (company: Company, reportId: string) =>
  asOwnerFor(
    company.orgId,
    async (db) =>
      (
        await db.query<Row>("SELECT status, status_reason, approved_by, current_step FROM sales_reports WHERE org_id = $1 AND report_id = $2", [
          company.orgId,
          reportId,
        ])
      ).rows[0],
    company.database,
  );

/** Records a report for this person; its run hasn't been created yet. */
async function newReport(who: TenantContext): Promise<ReportParams> {
  const reportId = crypto.randomUUID();
  await forTenant(who, (db) => recordReport(db, who, reportId, { from: "2025-12-01", to: "2026-11-30" }), { write: true });
  return { tenant: tenantEnvelope(who), reportId };
}

/** A real run, taken as far as waiting for approval. */
async function waitingReport(starter: TenantContext) {
  const params = await newReport(starter);
  const instance = await introspectWorkflowInstance(env.SALES_REPORTS, params.reportId);
  await env.SALES_REPORTS.create({ id: params.reportId, params });
  expect(await instance.waitForStepResult({ name: "save report" })).toBe("awaiting_approval");
  return { instance, params, runId: params.reportId, [Symbol.asyncDispose]: () => instance.dispose() };
}

describe("approving a report", () => {
  it("publishes it, for the whole company to see", async () => {
    const admin = await addMember(shared, "admin");
    const colleague = await addMember(shared);
    await using report = await waitingReport(await addMember(shared));
    expect((await call(colleague, "get_report_status", report.runId)).isError).toBe(true);

    const result = await approve(admin, report.runId);
    expect(result.isError, text(result)).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ run_id: report.runId, status: "approval_sent" });
    await report.instance.waitForStatus("complete");
    expect(await report.instance.getOutput()).toEqual({ status: "published" });
    expect(await reportRow(shared, report.runId)).toEqual({ status: "published", status_reason: null, approved_by: admin.userId, current_step: null });
    expect((await call(colleague, "get_report_status", report.runId)).structuredContent).toMatchObject({ status: "published" });

    const again = await approve(admin, report.runId);
    expect(again.isError).toBe(true);
    expect(text(again)).toMatch(/already published/);
  });

  it("works for an admin's own report, and in a dedicated company's database", async () => {
    const admin = await addMember(dedicated, "admin");
    await using report = await waitingReport(admin);
    expect((await approve(admin, report.runId)).isError).toBeFalsy();
    await report.instance.waitForStatus("complete");
    expect(await reportRow(dedicated, report.runId)).toMatchObject({ status: "published", approved_by: admin.userId });
  });

  it("is refused for a member, even the one who started it", async () => {
    const starter = await addMember(shared);
    await using report = await waitingReport(starter);
    for (const member of [starter, await addMember(shared)]) {
      const result = await approve(member, report.runId);
      expect(result.isError).toBe(true);
      expect(text(result)).toMatch(/^Forbidden \(403\): only admins/);
    }
    expect(await reportRow(shared, report.runId)).toMatchObject({ status: "awaiting_approval" });
  });

  it("tells another company's admin the same as for a report that doesn't exist, and changes nothing", async () => {
    const outsider = await addMember(other, "admin");
    await using report = await waitingReport(await addMember(shared));
    const unknownId = crypto.randomUUID();
    const real = await approve(outsider, report.runId);
    expect(real.isError).toBe(true);
    expect(text(real).replace(report.runId, "<id>")).toBe(text(await approve(outsider, unknownId)).replace(unknownId, "<id>"));
    expect(await reportRow(shared, report.runId)).toMatchObject({ status: "awaiting_approval" });
  });

  it("is refused before the report is ready", async () => {
    const admin = await addMember(shared, "admin");
    const { reportId } = await newReport(await addMember(shared));
    const result = await approve(admin, reportId);
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/isn't ready yet/);
  });
});

describe("authority at run time: right before publishing", () => {
  it("refuses when the approver is demoted between approving and publishing", async () => {
    const admin = await addMember(shared, "admin");
    await using report = await waitingReport(await addMember(shared));
    await setRole(admin, "member");
    expect((await approve(admin, report.runId)).isError).toBeFalsy(); // the tool still saw an admin
    await report.instance.waitForStatus("complete");
    expect(await report.instance.getOutput()).toEqual({ status: "refused" });
    expect(await reportRow(shared, report.runId)).toMatchObject({
      status: "refused",
      approved_by: null,
      status_reason: "Not published: the person who approved it is no longer an admin of the company.",
    });
  });

  it("refuses when the approver is removed", async () => {
    const admin = await addMember(shared, "admin");
    await using report = await waitingReport(await addMember(shared));
    await removeMember(admin);
    await approve(admin, report.runId);
    await report.instance.waitForStatus("complete");
    const row = await reportRow(shared, report.runId);
    expect(row).toMatchObject({ status: "refused", approved_by: null });
    expect(row!.status_reason).toMatch(/approved it is no longer a member/);
  });

  it("refuses when the person who started it is removed while it waits", async () => {
    const admin = await addMember(shared, "admin");
    const starter = await addMember(shared);
    await using report = await waitingReport(starter);
    await removeMember(starter);
    await approve(admin, report.runId);
    await report.instance.waitForStatus("complete");
    const row = await reportRow(shared, report.runId);
    expect(row).toMatchObject({ status: "refused", approved_by: null });
    expect(row!.status_reason).toMatch(/started this report is no longer a member/);
  });

  it("refuses an approval that names another company, or nobody", async () => {
    const outsider = await addMember(other, "admin");
    for (const payload of [{ approver: tenantEnvelope(outsider) }, { approved: true }]) {
      await using report = await waitingReport(await addMember(shared));
      // Sent straight to the run, as from the Cloudflare dashboard: the tool would never send it.
      await (await env.SALES_REPORTS.get(report.runId)).sendEvent({ type: APPROVAL_EVENT, payload });
      await report.instance.waitForStatus("complete");
      expect(await reportRow(shared, report.runId)).toMatchObject({ status: "refused", approved_by: null });
    }
  });

  it("stays published if the step runs again after the approver was demoted", async () => {
    const admin = await addMember(shared, "admin");
    await using report = await waitingReport(await addMember(shared));
    const approval = { approver: tenantEnvelope(admin) };
    expect(await publishIfAllowed(report.params, approval)).toBe("published");
    const row = await reportRow(shared, report.runId);
    await setRole(admin, "member");
    expect(await publishIfAllowed(report.params, approval)).toBe("published");
    expect(await reportRow(shared, report.runId)).toEqual(row);
  });
});

describe("when nobody approves", () => {
  it("expires the report, and it can't be approved any more", async () => {
    const admin = await addMember(shared, "admin");
    const params = await newReport(await addMember(shared));
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, params.reportId);
    await instance.modify((m) => m.forceEventTimeout({ name: "wait for approval" }));
    await env.SALES_REPORTS.create({ id: params.reportId, params });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ status: "expired" });
    expect((await reportRow(shared, params.reportId))!.status_reason).toMatch(/within 3 days/);
    const late = await approve(admin, params.reportId);
    expect(late.isError).toBe(true);
    expect(text(late)).toMatch(/can't be approved any more/);
  });
});
