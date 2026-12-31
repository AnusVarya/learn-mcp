import Stripe from "stripe";
import { companyForStripeId } from "../db/client";
import { logSafely } from "../db/safe-error";
import { PAYING_STATUSES, type Plan, planForLookupKey } from "./plans";
import { applyPlanChange, sessionPlan } from "./store";
import { stripeClient, webhookSecret } from "./stripe";

// POST /stripe/webhook. No signed-in user: the signature proves it's Stripe,
// and the company comes only from the Checkout session this server recorded,
// never from metadata or anything else in the event.

const idOf = (value: string | { id: string } | null | undefined) => (typeof value === "string" ? value : (value?.id ?? ""));

export async function handleStripeWebhook(request: Request): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
  const stripe = stripeClient();
  const secret = webhookSecret();
  if (!stripe || !secret) return new Response("Billing isn't set up", { status: 503 });

  let event: Stripe.Event;
  try {
    // The exact bytes Stripe signed, so read the text before anything parses it.
    event = await stripe.webhooks.constructEventAsync(
      await request.text(),
      request.headers.get("stripe-signature") ?? "",
      secret,
      undefined,
      Stripe.createSubtleCryptoProvider(),
    );
  } catch {
    return new Response("Bad signature", { status: 400 });
  }
  if (event.livemode) return new Response("Test mode only", { status: 400 });

  try {
    const outcome = await process(stripe, event);
    console.log({ event: "billing.webhook", type: event.type, stripeEventId: event.id, outcome });
    return Response.json({ received: true, outcome });
  } catch (error) {
    // A 500 makes Stripe send it again later; nothing was half applied.
    logSafely("billing webhook failed", error);
    return new Response("Try again", { status: 500 });
  }
}

async function process(stripe: Stripe, event: Stripe.Event): Promise<string> {
  const base = { eventId: event.id, type: event.type, created: event.created };

  if (event.type === "checkout.session.completed") {
    const session = event.data.object;
    const orgId = await companyForStripeId("session", session.id);
    if (!orgId) return "unknown_session";
    const bought = await sessionPlan(orgId, session.id);
    const subscriptionId = idOf(session.subscription);
    if (!bought || !subscriptionId) return "ignored";
    // Ask Stripe how the subscription stands now: it may have been cancelled
    // before this event reached us.
    const subscription = await stripe.subscriptions.retrieve(subscriptionId);
    const paying = PAYING_STATUSES.has(subscription.status);
    return applyPlanChange(orgId, {
      ...base,
      plan: paying ? bought : "free",
      status: subscription.status,
      customerId: idOf(session.customer),
      subscriptionId,
      sessionId: session.id,
    });
  }

  if (event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") {
    const subscription = event.data.object;
    const orgId = await companyForStripeId("subscription", subscription.id);
    if (!orgId) return "unknown_subscription";
    const status = event.type === "customer.subscription.deleted" ? "canceled" : subscription.status;
    let plan: Plan = "free";
    if (PAYING_STATUSES.has(status)) {
      const priced = planForLookupKey(subscription.items.data[0]?.price.lookup_key);
      // A price this server doesn't sell: change nothing rather than guess.
      if (!priced) return "unknown_price";
      plan = priced;
    }
    return applyPlanChange(orgId, { ...base, plan, status, customerId: idOf(subscription.customer), subscriptionId: subscription.id });
  }

  return "ignored";
}
