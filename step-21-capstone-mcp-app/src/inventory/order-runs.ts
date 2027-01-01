import { env } from "cloudflare:workers";
import { logSafely } from "../db/safe-error";
import type { TenantContext } from "../tenant/context";
import { companyRunId, tenantEnvelope } from "../tenant/keys";
import { ORDER_CHANGED } from "./order-workflow";

// Starting an order's Workflow run and telling it the order changed. Neither
// may fail the tool call that did the real work: the order is already saved,
// and the dashboard works out what is late without any run.

async function ensureRun(tenant: TenantContext, poNumber: number): Promise<string> {
  const id = companyRunId(tenant, String(poNumber));
  try {
    await env.PO_APPROVALS.create({ id, params: { tenant: tenantEnvelope(tenant), poNumber } });
  } catch (error) {
    // The run already exists. Cloudflare names its errors in the message.
    if (!(error instanceof Error && /already[._ ]exists/i.test(error.message))) throw error;
  }
  return id;
}

/** A new order: start its run. */
export async function orderCreated(tenant: TenantContext, poNumber: number): Promise<void> {
  try {
    await ensureRun(tenant, poNumber);
  } catch (error) {
    logSafely("Couldn't start the order's reminder run", error);
  }
}

/** Approved, sent, delivered or cancelled: wake the run (starting one for an order that has none). */
export async function orderChanged(tenant: TenantContext, poNumber: number): Promise<void> {
  try {
    const id = await ensureRun(tenant, poNumber);
    await (await env.PO_APPROVALS.get(id)).sendEvent({ type: ORDER_CHANGED, payload: {} });
  } catch (error) {
    logSafely("Couldn't tell the order's reminder run", error);
  }
}
