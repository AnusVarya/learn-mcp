import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { PLANS } from "../billing/plans";
import { hasRole, type TenantContext } from "../tenant/context";
import { planUsage, resetsOn, upgradeUrl } from "../usage/plan-usage";
import { widgetUri } from "../widgets/resources";
import { databaseFailed } from "./errors";

const GetMyPlanOutput = z.object({
  plan: z.enum(["free", "team", "business"]),
  plan_name: z.string(),
  subscription_status: z.string(),
  monthly_units: z.number().int(),
  used_units: z.number().int(),
  remaining_units: z.number().int(),
  resets_on: z.string().describe("The date (UTC) the count starts again."),
  can_upgrade: z.boolean().describe("true when this user is a company admin, who alone can change the plan."),
  upgrade_url: z.string(),
  plans: z.array(z.object({ name: z.string(), monthly_usd: z.number(), monthly_units: z.number().int() })),
});

export function registerGetMyPlan(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "get_my_plan",
    {
      title: "Show plan and usage",
      description:
        "Shows the user's company's plan, how many of this month's units it has used, when the count starts again and " +
        "what the other plans offer, on a small card. Use it when the user asks about their plan, limits or usage, and after they pay, " +
        "to see whether the plan has changed. It costs no units and changes nothing. It isn't about stock or orders. " +
        "To upgrade, use upgrade_plan.",
      inputSchema: z.strictObject({}),
      outputSchema: GetMyPlanOutput,
      annotations: { title: "Show plan and usage", readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: widgetUri("plan-usage") } },
    },
    async () => {
      try {
        const { plan, status, limit, used } = await planUsage(tenant);
        const result = {
          plan,
          plan_name: PLANS[plan].name,
          subscription_status: status,
          monthly_units: limit,
          used_units: used,
          remaining_units: Math.max(0, limit - used),
          resets_on: resetsOn(),
          can_upgrade: hasRole(tenant, "admin"),
          upgrade_url: upgradeUrl(),
          plans: Object.values(PLANS).map((p) => ({ name: p.name, monthly_usd: p.monthlyUsd, monthly_units: p.monthlyUnits })),
        };
        const text =
          `${result.plan_name} plan: ${used} of ${limit} units used this month, ${result.remaining_units} left. ` +
          `The count starts again on ${result.resets_on}. Plans: ${result.plans.map((p) => `${p.name} $${p.monthly_usd}/month, ${p.monthly_units} units`).join("; ")}. ` +
          `Upgrade page: ${result.upgrade_url}`;
        return { content: [{ type: "text" as const, text }], structuredContent: result };
      } catch (error) {
        return databaseFailed("get_my_plan", error, "It's safe to try again in a moment.");
      }
    },
  );
}
