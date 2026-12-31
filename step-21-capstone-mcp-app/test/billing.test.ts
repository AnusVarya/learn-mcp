import { env } from "cloudflare:workers";
import Stripe from "stripe";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getAuth } from "../src/auth/auth";
import { applyPlanChange, readBilling, recordCheckoutSession } from "../src/billing/store";
import { companyForStripeId, forTenant } from "../src/db/client";
import { usageMeter } from "../src/usage/meter-stub";
import { currentMonth } from "../src/usage/plan-usage";
import { connect, fetchWorker, tenant } from "./helpers";
import { asOwnerFor } from "./pg";

// Self-serve billing: who may pay, what Stripe's webhook may change, and the
// usage limit. Each company's plan and count are its own.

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
const countFor = (orgId: string, table: "stripe_events" | "checkout_sessions") =>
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
    const results = await Promise.all(Array.from({ length: 20 }, () => client.callTool({ name: "list_suppliers", arguments: {} })));
    expect(results.filter((r) => !r.isError)).toHaveLength(10);
    const refused = results.filter((r) => (r.structuredContent as { limit_reached?: boolean } | undefined)?.limit_reached);
    expect(refused).toHaveLength(10);
    expect(await meter.used(who.orgId, currentMonth())).toBe(100);
  });
});

// ---- One company never reaches another's billing ----

/** A signed-in person who is an admin of a new company of their own. */
async function signedInAdmin() {
  const email = `${unique("admin")}@stockroom.test`;
  const password = "correct horse battery staple";
  await getAuth().api.signUpEmail({ body: { email, password, name: "Admin" } });
  const signedIn = await getAuth().api.signInEmail({ body: { email, password }, asResponse: true });
  const cookie = signedIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const user = await env.AUTH_DB.prepare(`select "id" from "user" where "email" = ?`).bind(email).first<{ id: string }>();
  const orgId = unique("org");
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(`insert into "organization" ("id", "name", "slug", "createdAt") values (?, ?, ?, ?)`).bind(orgId, orgId, orgId, new Date().toISOString()),
    env.AUTH_DB.prepare(`insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, 'admin', ?)`).bind(unique("m"), orgId, user!.id, new Date().toISOString()),
  ]);
  return { cookie, orgId };
}

const billingRequest = (path: string, cookie: string, body: object, origin = new URL(env.PUBLIC_URL).origin) =>
  fetchWorker(`${env.PUBLIC_URL}${path}`, { method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(body) });

describe("another company", () => {
  it("can't be paid for, or have its subscription opened, by an admin of a different one", async () => {
    const a = await signedInAdmin();
    const b = await subscribe(unique("org"));
    vi.restoreAllMocks();
    const outside = vi.spyOn(globalThis, "fetch");
    for (const path of ["/billing/checkout", "/billing/portal"]) {
      expect((await billingRequest(path, a.cookie, { organizationId: b.orgId, plan: "team" })).status).toBe(403);
    }
    expect(outside).not.toHaveBeenCalled();
    expect(await countFor(b.orgId, "checkout_sessions")).toBe(1);
  });

  it("isn't reachable from another website's page, even with the admin's cookie", async () => {
    const a = await signedInAdmin();
    const response = await billingRequest("/billing/checkout", a.cookie, { organizationId: a.orgId, plan: "team" }, "https://evil.example");
    expect(response.status).toBe(403);
    expect(await countFor(a.orgId, "checkout_sessions")).toBe(0);
  });

  it("has billing rows the database itself hides from everyone else", async () => {
    const b = await subscribe(unique("org"));
    const other = { orgId: unique("org") };
    for (const table of ["company_billing", "checkout_sessions", "stripe_events"]) {
      const seen = await forTenant(other, (db) => db.query(`SELECT 1 FROM public.${table} WHERE org_id = $1`, [b.orgId]));
      expect(seen.rowCount, table).toBe(0);
      expect((await forTenant({ orgId: b.orgId }, (db) => db.query(`SELECT 1 FROM public.${table}`))).rowCount, table).toBeGreaterThan(0);
    }
    const changed = await forTenant(
      other,
      (db) => db.query("UPDATE public.company_billing SET plan = 'free' WHERE org_id = $1", [b.orgId]),
      { write: true },
    );
    expect(changed.rowCount).toBe(0);
    expect(await readBilling(b.orgId)).toMatchObject({ plan: "team" });
  });

  it("has its own usage meter", async () => {
    const a = tenant(unique("user"), unique("org"), "admin");
    const b = tenant(unique("user"), unique("org"), "admin");
    await usageMeter(a).charge(a.orgId, currentMonth(), 100, 100);
    expect(await usageMeter(b).used(b.orgId, currentMonth())).toBe(0);
    // Reaching A's object while naming B is refused, inside the object.
    await expect(async () => await usageMeter(a).used(b.orgId, currentMonth())).rejects.toThrow("another company");
  });
});
