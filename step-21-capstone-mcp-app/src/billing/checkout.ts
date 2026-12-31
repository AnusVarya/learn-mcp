import { env } from "cloudflare:workers";
import * as z from "zod";
import { getAuth } from "../auth/auth";
import { findMembership } from "../auth/membership";
import { logSafely } from "../db/safe-error";
import { tenantObjectName } from "../tenant/keys";
import { lookupKey, PAID_PLANS, type PaidPlan, PAYING_STATUSES } from "./plans";
import { type Billing, readBilling, recordCheckoutSession } from "./store";
import { stripeClient } from "./stripe";
import type Stripe from "stripe";

// POST /billing/checkout and /billing/portal, called by the /billing page. The
// person is the signed-in session's; the company they pick is only accepted if
// D1 says they're an admin of it now (this server's roles: admin and member).

const Body = z.object({ organizationId: z.string().min(1).max(200), plan: z.enum(PAID_PLANS).optional() });

const refuse = (status: number, message: string) => Response.json({ message }, { status });

/**
 * A Checkout page for one company, recorded before anyone can pay: the webhook
 * finds the company there. The caller has checked that the person is its admin.
 * Null when the plan has no price in Stripe.
 */
export async function createCheckout(
  stripe: Stripe,
  who: { orgId: string; userId: string },
  plan: PaidPlan,
  billing: Billing,
  email?: string,
): Promise<string | null> {
  const origin = new URL(env.PUBLIC_URL).origin;
  const [price] = (await stripe.prices.list({ lookup_keys: [lookupKey(plan)], active: true, limit: 1 })).data;
  if (!price) return null;
  const checkout = await stripe.checkout.sessions.create({
    mode: "subscription",
    line_items: [{ price: price.id, quantity: 1 }],
    ...(billing.customerId ? { customer: billing.customerId } : email ? { customer_email: email } : {}),
    success_url: `${origin}/billing?checkout=done`,
    cancel_url: `${origin}/billing`,
  });
  if (!checkout.url) return null;
  await recordCheckoutSession(who.orgId, checkout.id, plan, who.userId);
  return checkout.url;
}

export async function handleBillingAction(request: Request): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
  // The session cookie travels with the request, so only our own page may send it.
  const origin = new URL(env.PUBLIC_URL).origin;
  if (request.headers.get("origin") !== origin || !request.headers.get("content-type")?.startsWith("application/json")) {
    return refuse(403, "This request has to come from the billing page.");
  }
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return refuse(401, "Sign in first.");
  const body = Body.safeParse(await request.json().catch(() => null));
  if (!body.success) return refuse(400, "That request wasn't understood.");

  const { organizationId: orgId, plan } = body.data;
  const membership = await findMembership(env.AUTH_DB, session.user.id, orgId);
  if (membership?.role !== "admin") return refuse(403, "Only an admin of this company can change its plan.");

  const { success } = await env.MCP_RATE_LIMIT.limit({ key: tenantObjectName({ orgId, userId: session.user.id }) });
  if (!success) return refuse(429, "Too many requests. Wait a minute, then try again.");
  const stripe = stripeClient();
  if (!stripe) return refuse(503, "Billing isn't set up on this server yet.");

  try {
    const billing = await readBilling(orgId);
    if (new URL(request.url).pathname === "/billing/portal") {
      if (!billing.customerId) return refuse(409, "This company has no subscription yet.");
      const portal = await stripe.billingPortal.sessions.create({ customer: billing.customerId, return_url: `${origin}/billing` });
      return Response.json({ url: portal.url });
    }
    if (!plan) return refuse(400, "Choose a plan.");
    // A second subscription would bill the company twice.
    if (billing.subscriptionId && PAYING_STATUSES.has(billing.status)) {
      return refuse(409, "This company already has a subscription. Use Manage subscription to change or cancel it.");
    }
    const url = await createCheckout(stripe, { orgId, userId: session.user.id }, plan, billing, session.user.email);
    if (!url) return refuse(503, "That plan's price isn't in Stripe yet.");
    return Response.json({ url });
  } catch (error) {
    logSafely("billing action failed", error);
    return refuse(502, "The payment service couldn't be reached. Nothing was charged. Try again.");
  }
}
