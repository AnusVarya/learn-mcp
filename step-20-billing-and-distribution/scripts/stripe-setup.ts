import Stripe from "stripe";
import { lookupKey, PAID_PLANS, PLANS } from "../src/billing/plans.ts";

// npm run stripe:setup: creates the Team and Business products and their
// monthly prices in Stripe TEST mode. Running it twice creates nothing new.

const key = process.env.STRIPE_SECRET_KEY;
if (!key?.startsWith("sk_test_")) {
  console.error("Put your Stripe TEST secret key (sk_test_...) in .env as STRIPE_SECRET_KEY.");
  process.exit(1);
}
const stripe = new Stripe(key);

for (const plan of PAID_PLANS) {
  const found = (await stripe.prices.list({ lookup_keys: [lookupKey(plan)], active: true, limit: 1 })).data[0];
  if (found) {
    console.log(`${PLANS[plan].name}: already there (${found.id})`);
    continue;
  }
  const price = await stripe.prices.create({
    currency: "usd",
    unit_amount: PLANS[plan].monthlyUsd * 100,
    recurring: { interval: "month" },
    lookup_key: lookupKey(plan),
    product_data: { name: `Stockroom ${PLANS[plan].name}` },
  });
  console.log(`${PLANS[plan].name}: created (${price.id})`);
}
