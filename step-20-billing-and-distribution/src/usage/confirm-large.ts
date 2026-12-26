import type { CallToolResult, InputRequiredResult, ServerContext } from "@modelcontextprotocol/server";
import { requireConfirmation } from "../confirm/confirm";
import type { TenantContext } from "../tenant/context";
import { limitsOn, planUsage } from "./plan-usage";
import { LARGE_SHARE } from "./units";

// Before an action that takes a large share of the month's allowance, the
// person confirms, with the step 16 sealed confirmation.

/** Null when the tool may go ahead; otherwise what it must return instead. */
export async function confirmLargeUse(
  ctx: ServerContext,
  tenant: TenantContext,
  request: { tool: string; args: Record<string, unknown>; units: number; what: string },
): Promise<CallToolResult | InputRequiredResult | null> {
  if (!limitsOn()) return null;
  const { used, limit } = await planUsage(tenant);
  if (request.units < limit * LARGE_SHARE) return null;
  // meterToolCalls has already counted this call, so take it off to show what was there before.
  const before = Math.max(0, used - request.units);
  return requireConfirmation(ctx, tenant, {
    tool: request.tool,
    args: request.args,
    summary:
      `${request.what} uses ${request.units} of your company's ${limit} monthly units ` +
      `(${Math.round((request.units / limit) * 100)}%). ${before} are used so far, so ${limit - before - request.units} would be left.`,
    typeToConfirm: "REPORT",
  });
}
