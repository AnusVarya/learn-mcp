import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import * as z from "zod";
import { logSafely, safeErrorFields } from "../db/safe-error";
import { companyRunId, TenantEnvelope } from "../tenant/keys";
import { orderState, raiseReminder, type ReminderKind, type ReminderLevel } from "./reminders";

// One run per purchase order. It waits for the order to be approved, then for
// the delivery, and records a reminder when a wait runs out. It never
// approves, sends or receives.
//
// After every wake it reads the order from Neon again, so a lost or repeated
// event changes nothing. Code between steps only decides from saved results;
// the clock is read inside steps.

export const ORDER_CHANGED = "order_changed";
export const APPROVAL_WAIT = "2 days";
/** When nothing is left to remind about, or after the last reminder. */
const IDLE_WAIT = "90 days";
/** A bound on the loop: far more changes than one order sees. */
const MAX_WAITS = 40;
const MAX_TIMEOUT_SECONDS = 365 * 24 * 60 * 60;

export const OrderRunParams = z.object({ tenant: TenantEnvelope, poNumber: z.number().int().positive() });
export type OrderRunParams = z.infer<typeof OrderRunParams>;

const DATABASE_STEP = {
  retries: { limit: 5, delay: "10 seconds", backoff: "exponential" },
  timeout: "1 minute",
} satisfies WorkflowStepConfig;

/** Cloudflare keeps a failed step's error, and a Postgres error can quote a row. Pass on only the safe fields. */
async function withSafeErrors<T>(what: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    logSafely(`po_approval: ${what} failed`, error);
    const { code, name } = safeErrorFields(error);
    throw new Error(`${what} failed (${code ?? name ?? "unknown error"})`);
  }
}

type Due = { kind: ReminderKind; level: ReminderLevel };

export class PurchaseOrderWorkflow extends WorkflowEntrypoint<Env, OrderRunParams> {
  async run(event: Readonly<WorkflowEvent<OrderRunParams>>, step: WorkflowStep): Promise<{ status: string }> {
    const parsed = OrderRunParams.safeParse(event.payload);
    if (!parsed.success || companyRunId(parsed.data.tenant, String(parsed.data.poNumber)) !== event.instanceId) {
      throw new NonRetryableError("This run's parameters don't name its own order.");
    }
    const { tenant, poNumber } = parsed.data;
    const read = (name: string) => step.do(name, DATABASE_STEP, () => withSafeErrors(name, () => orderState(tenant, poNumber)));

    let order = await read("read order");
    let approvalReminders = 0;
    let deliveryReminded = false;

    for (let n = 1; n <= MAX_WAITS; n++) {
      if (!order) return { status: "missing" };
      if (order.status === "received" || order.status === "cancelled") return { status: order.status };

      let timeout: WorkflowSleepDuration | number = IDLE_WAIT;
      let due: Due | null = null;
      if (order.status === "draft") {
        if (approvalReminders < 2) {
          timeout = APPROVAL_WAIT;
          due = { kind: "approval", level: approvalReminders === 0 ? "reminder" : "escalation" };
        }
      } else if (!deliveryReminded) {
        due = { kind: "delivery", level: "reminder" };
        // Milliseconds. Already late: no wait at all.
        timeout = Math.min(Math.max(order.seconds_until_late, 0), MAX_TIMEOUT_SECONDS) * 1000;
      }

      if (timeout !== 0) {
        let changed = true;
        try {
          await step.waitForEvent(`wait ${n}`, { type: ORDER_CHANGED, timeout });
        } catch {
          changed = false; // waitForEvent throws when the time is up.
        }
        if (changed) {
          order = await read(`read order ${n}`);
          continue;
        }
      }
      if (!due) return { status: "gave_up" };

      const { kind, level } = due;
      const outcome = await step.do(`remind ${n}`, DATABASE_STEP, () =>
        withSafeErrors(`remind ${n}`, () => raiseReminder(this.env.AUTH_DB, tenant, poNumber, kind, level)),
      );
      if (outcome === "no_longer_member") {
        console.warn({ event: "reminders.stopped", orgId: tenant.orgId, poNumber, reason: "the person the run acts for has left the company" });
        return { status: "stopped" };
      }
      if (kind === "approval") approvalReminders++;
      else deliveryReminded = true;
      order = await read(`read order ${n}`);
    }
    return { status: "gave_up" };
  }
}
