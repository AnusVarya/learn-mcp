import { type CallToolResult, isInputRequiredResult, type McpServer } from "@modelcontextprotocol/server";
import { PLANS } from "../billing/plans";
import { readBilling } from "../billing/store";
import { logSafely } from "../db/safe-error";
import type { TenantContext } from "../tenant/context";
import { usageMeter } from "./meter-stub";
import { currentMonth, limitsOn, resetsOn, upgradeUrl } from "./plan-usage";
import { unitsFor } from "./units";

// Step 20: every tool call checks the company's plan and takes its units before
// it runs. A call that does nothing (an error, a question to the person, a
// report that was already running) gets them back.

const notCharged = new WeakSet<object>();

/** Marks a tool's result as one that started nothing new, so it costs nothing. */
export function noCharge<T extends object>(result: T): T {
  notCharged.add(result);
  return result;
}

const didNothing = (result: unknown) =>
  isInputRequiredResult(result as never) ||
  (typeof result === "object" && result !== null && (notCharged.has(result) || (result as { isError?: boolean }).isError === true));

function limitReached(tenant: TenantContext, plan: string, used: number, limit: number, units: number): CallToolResult {
  const url = upgradeUrl();
  const who =
    tenant.role === "admin"
      ? `To upgrade, open ${url} in a browser, or ask me to upgrade the plan.`
      : `Ask a company admin to upgrade at ${url}.`;
  return {
    isError: true,
    content: [
      {
        type: "text",
        text:
          `Nothing was done: your company has used ${used} of ${limit} units this month on the ${plan} plan, and this needs ${units}. ` +
          `The count starts again on ${resetsOn()} (UTC). ${who} After an upgrade, the same request will work.`,
      },
    ],
    structuredContent: { limit_reached: true, used_units: used, monthly_units: limit, resets_on: resetsOn(), upgrade_url: url },
  };
}

const UNAVAILABLE: CallToolResult = {
  isError: true,
  content: [{ type: "text", text: "Nothing was done: your company's plan couldn't be checked just now. It's safe to try again in a moment." }],
};

/** Wraps every tool registered on `server` from now on. Call it after auditToolCalls, so refusals are logged too. */
export function meterToolCalls(server: McpServer, tenant: TenantContext): void {
  const register = server.registerTool.bind(server) as (name: string, config: object, ...rest: unknown[]) => unknown;
  const metered = (name: string, config: object, ...rest: unknown[]) => {
    const callback = rest.at(-1);
    if (typeof callback !== "function") return register(name, config, ...rest);
    const wrapped = async (...callArgs: unknown[]) => {
      const run = () => (callback as (...a: unknown[]) => unknown)(...callArgs);
      const units = !limitsOn() ? 0 : unitsFor(name, callArgs.length > 1 ? callArgs[0] : {});
      if (units === 0) return run();

      const month = currentMonth();
      const meter = usageMeter(tenant);
      try {
        const { plan } = await readBilling(tenant.orgId);
        const { name: planName, monthlyUnits } = PLANS[plan];
        const { ok, used } = await meter.charge(tenant.orgId, month, units, monthlyUnits);
        if (!ok) return limitReached(tenant, planName, used, monthlyUnits, units);
      } catch (error) {
        logSafely(`${name}: couldn't check the plan`, error);
        return UNAVAILABLE;
      }

      const refund = () => meter.refund(tenant.orgId, month, units).catch((error: unknown) => logSafely("couldn't refund units", error));
      let result: unknown;
      try {
        result = await run();
      } catch (error) {
        await refund();
        throw error;
      }
      if (didNothing(result)) await refund();
      return result;
    };
    return register(name, config, ...rest.slice(0, -1), wrapped);
  };
  server.registerTool = metered as McpServer["registerTool"];
}
