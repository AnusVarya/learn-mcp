import { env } from "cloudflare:workers";
import { type Plan, PLANS } from "../billing/plans";
import { readBilling } from "../billing/store";
import type { TenantContext } from "../tenant/context";
import { usageMeter } from "./meter-stub";

/** "off" is only for the tests that are about something else (vitest.config.ts). */
export const limitsOn = () => (env.USAGE_LIMITS as string) !== "off";

export const currentMonth = (now = new Date()) => now.toISOString().slice(0, 7);

/** The first day of the next month, when the count starts again (UTC). */
export const resetsOn = (now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);

/** The plan lives outside the chat: an admin signs in on this page and pays on Stripe. */
export const upgradeUrl = () => `${new URL(env.PUBLIC_URL).origin}/billing`;

export type PlanUsage = { plan: Plan; status: string; limit: number; used: number };

/** The company's plan, as Stripe's webhook last set it, and this month's count. */
export async function planUsage(tenant: Pick<TenantContext, "orgId">): Promise<PlanUsage> {
  const [billing, used] = await Promise.all([readBilling(tenant.orgId), usageMeter(tenant).used(tenant.orgId, currentMonth())]);
  return { plan: billing.plan, status: billing.status, limit: PLANS[billing.plan].monthlyUnits, used };
}
