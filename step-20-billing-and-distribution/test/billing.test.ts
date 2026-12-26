import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import Stripe from "stripe";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { copyDemoCompany } from "../scripts/seed-demo";
import { getAuth } from "../src/auth/auth";
import { applyPlanChange, readBilling, recordCheckoutSession } from "../src/billing/store";
import { companyForStripeId, forTenant } from "../src/db/client";
import { ImportMessage } from "../src/imports/messages";
import { ORDER_IMPORTS_QUEUE } from "../src/imports/queue";
import worker from "../src/index";
import { readPage, saveFinishedReport, startReport } from "../src/reports/steps";
import { recordReport } from "../src/reports/store";
import { computeTotals } from "../src/reports/totals";
import { tenantEnvelope } from "../src/tenant/keys";
import { usageMeter } from "../src/usage/meter-stub";
import { currentMonth } from "../src/usage/plan-usage";
import { connect, fetchWorker, tenant } from "./helpers";
import { asOwnerFor } from "./pg";
import { addMember, type Company } from "./report-helpers";

// Step 20, billing: the tests that must pass before the step is done.

const unique = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
const stripe = new Stripe("sk_test_not_a_real_key");

/** Delivers a signed Stripe event to the Worker, and returns what it did with it. */
async function send(type: string, object: object, { created = 1_000, id = unique("evt"), secret = env.STRIPE_WEBHOOK_SECRET } = {}) {
  const payload = JSON.stringify({ id, object: "event", type, created, livemode: false, data: { object } });
  const signature = await stripe.webhooks.generateTestHeaderStringAsync({ payload, secret, cryptoProvider: Stripe.createSubtleCryptoProvider() });
  const response = await fetchWorker("http://localhost/stripe/webhook", { method: "POST", body: payload, headers: { "stripe-signature": signature } });
  const body = response.ok ? ((await response.json()) as { outcome: string }) : { outcome: "rejected" };
  return { status: response.status, outcome: body.outcome };
}

/** Stripe's answer when the webhook asks how a subscription stands. */
const stripeSays = (status: string) =>
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ object: "subscription", status }));

afterEach(() => vi.restoreAllMocks());

/** A company with a recorded Checkout session, not yet paid. */
async function checkout(orgId = unique("org"), plan: "team" | "business" = "team") {
  const sessionId = unique("cs");
  const subscriptionId = unique("sub");
  await recordCheckoutSession(orgId, sessionId, plan, "admin-1");
  stripeSays("active");
  return { orgId, sessionId, subscriptionId, session: { id: sessionId, subscription: subscriptionId, customer: "cus_1" } };
}

const subscription = (id: string, plan: string, status = "active", extra: object = {}) => ({
  id,
  status,
  customer: "cus_1",
  items: { data: [{ price: { lookup_key: `stockroom_${plan}_monthly` } }] },
  ...extra,
});

/** Pays for `plan` through the webhook, and returns a way to cancel it the same way. */
async function subscribe(orgId: string, plan: "team" | "business" = "team") {
  const paid = await checkout(orgId, plan);
  expect((await send("checkout.session.completed", paid.session, { created: 100 })).outcome).toBe("applied");
  return {
    ...paid,
    cancel: async () => expect((await send("customer.subscription.deleted", subscription(paid.subscriptionId, plan), { created: 200 })).outcome).toBe("applied"),
  };
}

type Row = Record<string, unknown>;
const billingRow = (orgId: string) =>
  asOwnerFor(orgId, async (db) => (await db.query<Row>("SELECT * FROM company_billing WHERE org_id = $1", [orgId])).rows[0]);
const countFor = (orgId: string, table: "stripe_events" | "checkout_sessions" | "orders") =>
  asOwnerFor(orgId, async (db) => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId])).rows[0]!.n);

// ---- Who may upgrade ----

describe("a member who isn't an admin (this server has no owner role) tries to upgrade", () => {
  it("is refused by the upgrade_plan tool, and Stripe is never called", async () => {
    const who = tenant(unique("user"), unique("org"), "member");
    const outside = vi.spyOn(globalThis, "fetch");
    const client = await connect(who);
    const result = await client.callTool({ name: "upgrade_plan", arguments: { plan: "team" } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("admin");
    expect(outside).not.toHaveBeenCalled();
    expect(await countFor(who.orgId, "checkout_sessions")).toBe(0);
  });

  it("is refused by the billing page's request, signed in and all", async () => {
    const email = `${unique("member")}@stockroom.test`;
    const password = "correct horse battery staple";
    await getAuth().api.signUpEmail({ body: { email, password, name: "Member" } });
    const signedIn = await getAuth().api.signInEmail({ body: { email, password }, asResponse: true });
    const cookie = signedIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const user = await env.AUTH_DB.prepare(`select "id" from "user" where "email" = ?`).bind(email).first<{ id: string }>();
    const orgId = unique("org");
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(`insert into "organization" ("id", "name", "slug", "createdAt") values (?, ?, ?, ?)`).bind(orgId, orgId, orgId, new Date().toISOString()),
      env.AUTH_DB.prepare(`insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, 'member', ?)`).bind(unique("m"), orgId, user!.id, new Date().toISOString()),
    ]);
    const outside = vi.spyOn(globalThis, "fetch");
    const response = await fetchWorker(`${env.PUBLIC_URL}/billing/checkout`, {
      method: "POST",
      headers: { cookie, origin: new URL(env.PUBLIC_URL).origin, "content-type": "application/json" },
      body: JSON.stringify({ organizationId: orgId, plan: "team" }),
    });
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("Only an admin");
    expect(outside).not.toHaveBeenCalled();
    expect(await countFor(orgId, "checkout_sessions")).toBe(0);
  });
});

// ---- The webhook ----

describe("the Stripe webhook", () => {
  it("refuses a wrong signature", async () => {
    expect((await send("checkout.session.completed", { id: "cs_x" }, { secret: "whsec_wrong" })).status).toBe(400);
  });

  it("for company A's session can't change company B's plan, even when its metadata names B", async () => {
    const b = await subscribe(unique("org"), "business");
    const before = await billingRow(b.orgId);
    const a = await checkout();
    const namingB = { metadata: { orgId: b.orgId, organizationId: b.orgId }, client_reference_id: b.orgId };

    expect((await send("checkout.session.completed", { ...a.session, ...namingB })).outcome).toBe("applied");
    expect(await billingRow(b.orgId)).toEqual(before);
    expect(await readBilling(a.orgId)).toMatchObject({ plan: "team" });

    const cancelA = subscription(a.subscriptionId, "team", "canceled", namingB);
    expect((await send("customer.subscription.deleted", cancelA, { created: 2_000 })).outcome).toBe("applied");
    expect(await billingRow(b.orgId)).toEqual(before);
    expect(await readBilling(a.orgId)).toMatchObject({ plan: "free", status: "canceled" });
  });

  it("delivered twice changes the plan once", async () => {
    const a = await checkout();
    const id = unique("evt");
    expect((await send("checkout.session.completed", a.session, { id })).outcome).toBe("applied");
    const once = await billingRow(a.orgId);
    expect((await send("checkout.session.completed", a.session, { id })).outcome).toBe("duplicate");
    expect(await billingRow(a.orgId)).toEqual(once);
    expect(await countFor(a.orgId, "stripe_events")).toBe(1);
  });

  it("that is older, arriving after a newer one, doesn't undo it", async () => {
    const a = await subscribe(unique("org"));
    const update = (plan: string, created: number) => send("customer.subscription.updated", subscription(a.subscriptionId, plan), { created });
    expect((await update("business", 300)).outcome).toBe("applied");
    expect((await update("team", 200)).outcome).toBe("older");
    expect(await readBilling(a.orgId)).toMatchObject({ plan: "business", status: "active" });
  });

  it("doesn't bring back a cancelled plan", async () => {
    const a = await subscribe(unique("org"));
    await a.cancel();
    for (const created of [150, 200]) await send("customer.subscription.updated", subscription(a.subscriptionId, "team"), { created });
    expect(await readBilling(a.orgId)).toMatchObject({ plan: "free", status: "canceled" });
  });

  it("ignores a session this server never recorded", async () => {
    const answer = await send("checkout.session.completed", { id: unique("cs"), subscription: "sub_x", metadata: { orgId: "org_x" } });
    expect(answer.outcome).toBe("unknown_session");
  });

  it("finds a company only by its own session ID, and another subscription leaves the plan alone", async () => {
    const a = await checkout();
    expect(await companyForStripeId("session", a.sessionId)).toBe(a.orgId);
    expect(await companyForStripeId("session", unique("cs"))).toBeNull();
    expect(await companyForStripeId("subscription", a.sessionId)).toBeNull();
    const base = { type: "test", created: 10, status: "active", customerId: "cus_1", plan: "team" as const };
    expect(await applyPlanChange(a.orgId, { ...base, eventId: unique("evt"), subscriptionId: unique("sub"), sessionId: a.sessionId })).toBe("applied");
    expect(await applyPlanChange(a.orgId, { ...base, eventId: unique("evt"), plan: "free", subscriptionId: unique("sub") })).toBe("other_subscription");
  });
});

// ---- The usage limit ----

describe("twenty tool calls at once", () => {
  const vars = env as unknown as { USAGE_LIMITS: string };
  beforeAll(() => {
    vars.USAGE_LIMITS = "on";
  });
  afterAll(() => {
    vars.USAGE_LIMITS = "off";
  });

  it("can't go past the limit: with 10 units left, exactly 10 run", async () => {
    const who = tenant(unique("user"), unique("org"), "admin");
    const meter = usageMeter(who);
    await meter.charge(who.orgId, currentMonth(), 90, 100);
    const client = await connect(who);
    const results = await Promise.all(Array.from({ length: 20 }, () => client.callTool({ name: "list_orders", arguments: {} })));
    expect(results.filter((r) => !r.isError)).toHaveLength(10);
    const refused = results.filter((r) => (r.structuredContent as { limit_reached?: boolean } | undefined)?.limit_reached);
    expect(refused).toHaveLength(10);
    expect(await meter.used(who.orgId, currentMonth())).toBe(100);
  });
});

// ---- A cancellation while work is queued ----

/** A company with the demo data and an admin, on the Team plan. */
async function paidCompany() {
  const company: Company = { orgId: unique("org"), tier: "shared", database: "shared" };
  await asOwnerFor(company.orgId, (db) => copyDemoCompany(db, company.orgId));
  const admin = await addMember(company, "admin");
  const plan = await subscribe(company.orgId);
  vi.restoreAllMocks();
  return { company, admin, plan };
}

describe("a cancellation while an import is queued", () => {
  async function queueImport() {
    const paid = await paidCompany();
    const sent: unknown[] = [];
    vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (batch) => {
      for (const request of batch) sent.push(request.body);
      return { metadata: { metrics: { backlogCount: sent.length, backlogBytes: 0 } } };
    });
    const csv = "order_ref,customer,order_date,product,quantity\nR-1,Gulshan Mart,,Sunflower Oil 5L,1\nR-2,Gulshan Mart,,Basmati Rice 5kg,2\n";
    const client = await connect(paid.admin);
    const result = await client.callTool({ name: "bulk_import_orders", arguments: { csv } });
    expect(result.isError).toBeFalsy();
    const importId = (result.structuredContent as { import_id: string }).import_id;
    return { ...paid, importId, messages: sent.map((m) => ImportMessage.parse(m)) };
  }

  async function deliver(bodies: unknown[]) {
    const batch = createMessageBatch(ORDER_IMPORTS_QUEUE, bodies.map((body) => ({ id: crypto.randomUUID(), timestamp: Date.now(), attempts: 1, body })));
    const ctx = createExecutionContext();
    await worker.queue(batch);
    return getQueueResult(batch, ctx);
  }

  const importRow = (orgId: string, importId: string) =>
    asOwnerFor(orgId, async (db) => (await db.query<Row>("SELECT status, status_reason FROM imports WHERE org_id = $1 AND import_id = $2", [orgId, importId])).rows[0]);

  it("creates no orders once the plan has ended", async () => {
    const { company, plan, importId, messages } = await queueImport();
    const orders = await countFor(company.orgId, "orders");
    await plan.cancel();
    await deliver(messages);
    expect(await countFor(company.orgId, "orders")).toBe(orders);
    expect(await importRow(company.orgId, importId)).toMatchObject({ status: "refused", status_reason: expect.stringContaining("paid plan ended") });
  });

  it("finishes normally when the plan stays", async () => {
    const { company, importId, messages } = await queueImport();
    const orders = await countFor(company.orgId, "orders");
    await deliver(messages);
    expect(await countFor(company.orgId, "orders")).toBe(orders + 2);
    expect(await importRow(company.orgId, importId)).toMatchObject({ status: "done" });
  });
});

describe("a cancellation while a report is queued or running", () => {
  const period = { from: "2025-12-01", to: "2026-11-30" };

  async function queueReport() {
    const paid = await paidCompany();
    const reportId = crypto.randomUUID();
    await forTenant(paid.admin, (db) => recordReport(db, paid.admin, reportId, period), { write: true });
    return { ...paid, params: { tenant: tenantEnvelope(paid.admin), reportId } };
  }

  const reportRow = (orgId: string, reportId: string) =>
    asOwnerFor(orgId, async (db) => (await db.query<Row>("SELECT status, status_reason, report FROM sales_reports WHERE org_id = $1 AND report_id = $2", [orgId, reportId])).rows[0]);

  it("doesn't start reading orders", async () => {
    const { company, plan, params } = await queueReport();
    await plan.cancel();
    expect(await startReport(params)).toEqual({ go: false, outcome: "refused" });
    expect(await reportRow(company.orgId, params.reportId)).toMatchObject({ status: "refused", report: null, status_reason: expect.stringContaining("paid plan ended") });
  });

  it("already running, is stopped before it's saved", async () => {
    const { company, plan, params } = await queueReport();
    expect(await startReport(params)).toMatchObject({ go: true });
    const page = await readPage(params, period, 1, null);
    await plan.cancel();
    expect(await saveFinishedReport(params, computeTotals(period, [page.totals]))).toBe("refused");
    expect(await reportRow(company.orgId, params.reportId)).toMatchObject({ status: "refused", report: null });
  });

  it("saved before the cancellation stays saved, even if the step runs again", async () => {
    const { company, plan, params } = await queueReport();
    await startReport(params);
    const totals = computeTotals(period, [(await readPage(params, period, 1, null)).totals]);
    expect(await saveFinishedReport(params, totals)).toBe("awaiting_approval");
    await plan.cancel();
    expect(await saveFinishedReport(params, totals)).toBe("awaiting_approval");
    expect(await reportRow(company.orgId, params.reportId)).toMatchObject({ status: "awaiting_approval" });
  });
});
