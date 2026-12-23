import { logSafely } from "../db/safe-error";
import { WRITE_LIMIT, WRITE_WINDOW_MS } from "../state/rate-limit";
import { userState } from "../state/user-state-stub";
import type { TenantContext } from "../tenant/context";
import { env } from "cloudflare:workers";
import { tenantEnvelope, tenantObjectName } from "../tenant/keys";
import { toolError } from "./errors";

// Step 11: every write tool (each one annotated readOnlyHint: false) starts
// with
//   const limited = await checkWriteLimit(tenant);
//   if (limited) return limited;
// before it checks the role or touches any data, so a call over the limit
// changes nothing. test/rate-limit.test.ts fails if a write tool is missing it.
//
// The count is per person per company, in their UserState object, so one
// busy user (or a model stuck in a loop) can't slow anyone else down.

/** null when the call may go ahead; otherwise the tool result to return instead. */
export async function checkWriteLimit(tenant: TenantContext): Promise<ReturnType<typeof toolError> | null> {
  let slot;
  try {
    slot = await userState(tenant).takeWriteSlot(tenantEnvelope(tenant));
  } catch (error) {
    // Couldn't count the call. Refuse it rather than let writes through
    // uncounted; nothing has been done yet, so a retry is safe.
    logSafely("write limit check failed", error);
    return toolError("The rate limit couldn't be checked just now, so nothing was done. It's safe to try again in a few seconds.", "unavailable");
  }
  if (slot.ok) return null;
  if (slot.retryAfterSeconds === undefined) return toolError(slot.reason, "rate_limited");

  const seconds = slot.retryAfterSeconds;
  const at = new Date(Date.now() + seconds * 1000).toISOString().slice(11, 19);
  return toolError(
    `Rate limit reached: each user can make at most ${WRITE_LIMIT} changes per ${WRITE_WINDOW_MS / 1000} seconds. ` +
      `Nothing was done. Wait ${seconds} second${seconds === 1 ? "" : "s"} (until about ${at} UTC), then make this ` +
      "same call again. Reading tools still work in the meantime. Tell the user if they're waiting.",
    "rate_limited",
  );
}

/**
 * Step 16: searches by meaning (search_sales_policy, find_products) embed the
 * question on Workers AI, whose free allowance is small, so each person may
 * make at most 30 a minute in each company (SEARCH_RATE_LIMIT in
 * wrangler.jsonc). null when the search may go ahead.
 */
export async function checkSearchLimit(tenant: TenantContext): Promise<ReturnType<typeof toolError> | null> {
  const { success } = await env.SEARCH_RATE_LIMIT.limit({ key: tenantObjectName(tenant) });
  if (success) return null;
  return toolError(
    "Search limit reached: each user can make at most 30 searches a minute. Nothing was searched. Wait a minute, " +
      "then make this same call again. Other reading tools still work in the meantime.",
    "rate_limited",
  );
}
