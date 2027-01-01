import type { Client as McpClient } from "@modelcontextprotocol/client";
import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SAMPLES, seedCompany } from "../scripts/sample-data";
import { companyRunId, tenantEnvelope } from "../src/tenant/keys";
import type { TenantContext } from "../src/tenant/context";
import { connect, rpc, tenant } from "./helpers";
import { asOwnerFor } from "./pg";

// The purchase-order Workflow: whole runs through the real PO_APPROVALS
// binding, with its waits ended by the test.

type Result = { isError?: boolean; structuredContent?: Record<string, unknown> };
type Reminder = { kind: string; level: string; resolved: boolean };

const clients: McpClient[] = [];
afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
});

/** A company with sample 1, and a manager who is in D1 as a run will look for them. */
async function company() {
  const org = `rem${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const manager = tenant(`u${org}`, org, "admin");
  const now = new Date().toISOString();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(`insert into "organization" ("id", "name", "slug", "createdAt") values (?, ?, ?, ?)`).bind(org, org, org, now),
    env.AUTH_DB.prepare(`insert into "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") values (?, ?, ?, 0, ?, ?)`)
      .bind(manager.userId, "Test", `${org}@example.com`, now, now),
    env.AUTH_DB.prepare(`insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, 'admin', ?)`)
      .bind(`m${org}`, org, manager.userId, now),
  ]);
  await asOwnerFor(org, (db) => seedCompany(db, org, SAMPLES[0]!));
  return { org, manager };
}

const params = (who: TenantContext, poNumber: number) => ({ id: companyRunId(who, String(poNumber)), params: { tenant: tenantEnvelope(who), poNumber } });

const reminders = (org: string, poNumber: number) =>
  asOwnerFor(org, async (db) =>
    (
      await db.query<Reminder>(
        `SELECT kind, level, resolved_at IS NOT NULL AS resolved FROM purchase_order_reminders
         WHERE org_id = $1 AND po_number = $2 ORDER BY kind, level DESC`,
        [org, poNumber],
      )
    ).rows,
  );

/** Approves through the tool, answering the confirmation as a client without forms does. */
async function approve(who: TenantContext, poNumber: number) {
  const args = { po_number: poNumber };
  const first = (await rpc(who, "tools/call", { name: "approve_purchase_order", arguments: args }, { forms: false })).result as Result;
  await rpc(
    who,
    "tools/call",
    {
      name: "approve_purchase_order",
      arguments: { ...args, confirmation: first.structuredContent!.confirmation, typed_confirmation: `APPROVE ${poNumber}` },
    },
    { forms: false },
  );
}

describe("an order nobody approves", () => {
  it("gets a reminder, then an escalation, which approving it resolves", async () => {
    const { org, manager } = await company();
    const run = params(manager, 1);
    await using instance = await introspectWorkflowInstance(env.PO_APPROVALS, run.id);
    await instance.modify(async (m) => {
      await m.forceEventTimeout({ name: "wait 1" });
      await m.forceEventTimeout({ name: "wait 2" });
    });
    await env.PO_APPROVALS.create(run);
    await instance.waitForStepResult({ name: "read order 2" });
    expect(await reminders(org, 1)).toEqual([
      { kind: "approval", level: "reminder", resolved: false },
      { kind: "approval", level: "escalation", resolved: false },
    ]);

    const client = await connect(manager);
    clients.push(client);
    const card = (await client.callTool({ name: "get_purchase_order", arguments: { po_number: 1 } })) as Result;
    expect(card.structuredContent!.reminders).toHaveLength(2);
    const dash = (await client.callTool({ name: "show_inventory_dashboard", arguments: {} })) as Result;
    expect(JSON.stringify(dash.structuredContent)).toContain("escalated");

    await approve(manager, 1);
    expect((await reminders(org, 1)).map((r) => r.resolved)).toEqual([true, true]);
  });
});

describe("a delivery that is late", () => {
  it("is reminded without waiting, and only once", async () => {
    const { org, manager } = await company();
    const run = params(manager, 2); // sent, expected four days ago
    await using instance = await introspectWorkflowInstance(env.PO_APPROVALS, run.id);
    await env.PO_APPROVALS.create(run);
    await instance.waitForStepResult({ name: "read order 1" });
    expect(await reminders(org, 2)).toEqual([{ kind: "delivery", level: "reminder", resolved: false }]);
  });
});

describe("the person the run acts for", () => {
  it("has left the company: nothing is recorded", async () => {
    const { org, manager } = await company();
    const run = params(manager, 1);
    await using instance = await introspectWorkflowInstance(env.PO_APPROVALS, run.id);
    await instance.modify(async (m) => {
      await m.forceEventTimeout({ name: "wait 1" });
    });
    await env.AUTH_DB.prepare(`delete from "member" where "organizationId" = ?`).bind(org).run();
    await env.PO_APPROVALS.create(run);
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ status: "stopped" });
    expect(await reminders(org, 1)).toEqual([]);
  });

  it("was demoted: reminders go on, as staff may make orders", async () => {
    const { org, manager } = await company();
    const run = params(manager, 1);
    await using instance = await introspectWorkflowInstance(env.PO_APPROVALS, run.id);
    await instance.modify(async (m) => {
      await m.forceEventTimeout({ name: "wait 1" });
    });
    await env.AUTH_DB.prepare(`update "member" set "role" = 'member' where "organizationId" = ?`).bind(org).run();
    await env.PO_APPROVALS.create(run);
    await instance.waitForStepResult({ name: "remind 1" });
    expect(await reminders(org, 1)).toHaveLength(1);
  });
});

describe("another company", () => {
  it("can't be reached through a run's parameters", async () => {
    const a = await company();
    const b = await company();
    // A's run ID, B's order.
    const id = companyRunId(a.manager, "1");
    await using instance = await introspectWorkflowInstance(env.PO_APPROVALS, id);
    await env.PO_APPROVALS.create({ id, params: { tenant: tenantEnvelope(b.manager), poNumber: 1 } });
    await instance.waitForStatus("errored");
    expect(await reminders(b.org, 1)).toEqual([]);
  });
});

describe("the tools", () => {
  it("start a run for a new order", async () => {
    const { manager } = await company();
    const client = await connect(manager);
    clients.push(client);
    const made = (await client.callTool({
      name: "create_purchase_order",
      arguments: { supplier: "Indus Foods", lines: [{ sku: "OIL-5L", quantity: 48 }], request_key: crypto.randomUUID() },
    })) as Result;
    const id = companyRunId(manager, String(made.structuredContent!.po_number));
    expect((await (await env.PO_APPROVALS.get(id)).status()).status).toMatch(/queued|running|waiting/);
  });
});
