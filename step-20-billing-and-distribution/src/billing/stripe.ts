import { env } from "cloudflare:workers";
import Stripe from "stripe";

// The only file that reads the Stripe secrets. Test mode only: a live key is
// treated as no key at all.

/** A Stripe client, or null when billing isn't set up. Built per request: nothing is shared. */
export function stripeClient(): Stripe | null {
  const key = env.STRIPE_SECRET_KEY;
  if (!key?.startsWith("sk_test_")) return null;
  return new Stripe(key, { httpClient: Stripe.createFetchHttpClient(), maxNetworkRetries: 1 });
}

export const webhookSecret = (): string | null => (env.STRIPE_WEBHOOK_SECRET?.startsWith("whsec_") ? env.STRIPE_WEBHOOK_SECRET : null);
