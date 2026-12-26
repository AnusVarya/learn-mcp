// The three plans (step 20). Prices live in Stripe, found by lookup key, so no
// price ID is configured anywhere. `npm run stripe:setup` creates them.

export const PLANS = {
  free: { name: "Free", monthlyUsd: 0, monthlyUnits: 100 },
  team: { name: "Team", monthlyUsd: 19, monthlyUnits: 3_000 },
  business: { name: "Business", monthlyUsd: 79, monthlyUnits: 20_000 },
} as const;

export type Plan = keyof typeof PLANS;
export type PaidPlan = Exclude<Plan, "free">;
export const PAID_PLANS = ["team", "business"] as const satisfies readonly PaidPlan[];

export const lookupKey = (plan: PaidPlan) => `stockroom_${plan}_monthly`;

export const planForLookupKey = (key: string | null | undefined): PaidPlan | null =>
  PAID_PLANS.find((plan) => lookupKey(plan) === key) ?? null;

/** Stripe statuses that keep the paid plan. past_due keeps it while Stripe retries the card. */
export const PAYING_STATUSES: ReadonlySet<string> = new Set(["active", "trialing", "past_due"]);
