import { type CallToolResult, type InputRequiredResult, inputRequired, inputResponse, type McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { createCheckout } from "../billing/checkout";
import { PAID_PLANS, PAYING_STATUSES, PLANS } from "../billing/plans";
import { readBilling } from "../billing/store";
import { stripeClient } from "../billing/stripe";
import { openSealed, sealConfirmation } from "../confirm/confirm";
import { logSafely } from "../db/safe-error";
import { supportsUrls } from "../reports/tasks";
import { hasRole, type TenantContext } from "../tenant/context";
import { upgradeUrl } from "../usage/plan-usage";
import { adminOnly, databaseFailed } from "./errors";
import { checkWriteLimit } from "./rate-limit";

// Payment happens on Stripe's page, never in the chat. A client with URL-mode
// elicitation gets input_required with the Checkout link; others get the plain
// link to the billing page. Nothing here changes the plan: only the webhook does.

const CHECKOUT_INPUT = "checkout";
/** Long enough to type a card number on Stripe's page. */
const PAYMENT_STATE_SECONDS = 30 * 60;

const UpgradePlanInput = z.strictObject({ plan: z.enum(PAID_PLANS).describe("The plan the user chose: team or business.") });

const say = (text: string): CallToolResult => ({ content: [{ type: "text", text }] });

export function registerUpgradePlan(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade the plan",
      description:
        "Starts an upgrade of the user's company's plan. Payment happens on Stripe's page outside the chat: the app " +
        "asks the user to open it, or this returns a link to give them. Never ask the user for card details. The plan " +
        "changes only once Stripe confirms the payment, so check get_my_plan afterwards. Only company admins may do " +
        "this. Use it only when the user asks to upgrade.",
      inputSchema: UpgradePlanInput,
      annotations: {
        title: "Upgrade the plan",
        readOnlyHint: false, // it creates a Stripe Checkout session
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true, // it calls Stripe
      },
    },
    async (args, ctx): Promise<CallToolResult | InputRequiredResult> => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (!hasRole(tenant, "admin")) return adminOnly("change the plan");

      const { plan } = args;
      const { name, monthlyUsd, monthlyUnits } = PLANS[plan];
      const request = { tool: "upgrade_plan", args };
      const link = `Open ${upgradeUrl()} in a browser to choose a plan and pay.`;
      try {
        const billing = await readBilling(tenant.orgId);
        const paying = PAYING_STATUSES.has(billing.status);
        if (paying && billing.plan === plan) return say(`Stripe has confirmed it: your company is on the ${name} plan.`);

        const state = ctx.mcpReq.requestState<string>();
        if (state !== undefined) {
          // The retry. Accepting a link means the person agreed to open it, not that they paid.
          if (!(await openSealed(tenant, request, state, ctx))) return say(`The payment request expired. The plan has not changed. ${link}`);
          const answer = inputResponse(ctx.mcpReq.inputResponses, CHECKOUT_INPUT);
          if (answer.kind !== "elicit" || answer.action !== "accept") return say("Cancelled. The plan has not changed.");
          return say(
            `Stripe hasn't confirmed a payment yet, so your company is still on the ${PLANS[billing.plan].name} plan. ` +
              "After paying, wait a minute and call get_my_plan.",
          );
        }

        if (billing.subscriptionId && paying) {
          return say(`Your company already has a subscription. To change it, an admin opens ${upgradeUrl()} and chooses Manage subscription.`);
        }
        const stripe = stripeClient();
        if (!supportsUrls(ctx) || !stripe) return say(`${link} The plan changes once Stripe confirms the payment.`);
        const url = await createCheckout(stripe, tenant, plan, billing);
        if (!url) return say(link);
        return inputRequired({
          inputRequests: {
            [CHECKOUT_INPUT]: inputRequired.elicitUrl({
              message: `Pay for the ${name} plan ($${monthlyUsd} a month, ${monthlyUnits.toLocaleString("en-US")} units) on Stripe's secure page.`,
              url,
            }),
          },
          requestState: await sealConfirmation(tenant, request, ctx, PAYMENT_STATE_SECONDS),
        });
      } catch (error) {
        logSafely("upgrade_plan failed", error);
        return databaseFailed("upgrade_plan", error, `Nothing was charged. ${link}`);
      }
    },
  );
}
