import { env } from "cloudflare:workers";
import { logSafely } from "../db/safe-error";
import type { TenantEnvelope } from "../tenant/keys";
import type { EventMessage } from "./messages";
import { inSpan } from "../observability/spans";

// Sends to the learn-mcp-step-17-events queue (the SALES_EVENTS binding in
// wrangler.jsonc).

/** The queues' names, as wrangler.jsonc names them. A copied step must change these together with the config. */
export const EVENTS_QUEUE = "learn-mcp-step-17-events";
export const EVENTS_DLQ = "learn-mcp-step-17-events-dlq";

/** The most messages sendBatch takes in one call. Ours are a few hundred bytes, far inside its size limit. */
export const MAX_PER_SEND = 100;

/**
 * Asks for the company's new events to be sent. Call it after the commit that
 * wrote them. It never throws: the order is saved, and so are its events, in
 * the outbox. If this send is lost, the company's next event or the hourly
 * sweep (sweep.ts) publishes them, late but not lost.
 */
export async function publishEvents(tenant: TenantEnvelope): Promise<void> {
  try {
    await sendEventMessages([{ v: 1, kind: "publish", tenant }]);
  } catch (error) {
    logSafely("events: couldn't queue a publish; the sweep will", error);
  }
}

/** Sends messages, 100 at a time. Throws if the queue can't be reached. */
export function sendEventMessages(messages: EventMessage[]): Promise<void> {
  // Step 17: one span per send, named for the queue, with how many messages.
  return inSpan("queue.send", { "messaging.system": "cloudflare_queues", "messaging.destination.name": EVENTS_QUEUE, "messaging.batch.message_count": messages.length }, async () => {
    for (let i = 0; i < messages.length; i += MAX_PER_SEND) {
      await env.SALES_EVENTS.sendBatch(messages.slice(i, i + MAX_PER_SEND).map((body) => ({ body, contentType: "json" as const })));
    }
  });
}
