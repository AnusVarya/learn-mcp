import { env } from "cloudflare:workers";
import type { ImportMessage } from "./messages";
import { inSpan } from "../observability/spans";

// Sends an import's messages to this environment's order-imports queue (the
// ORDER_IMPORTS producer binding in wrangler.jsonc), such as
// learn-mcp-step-19-order-imports in production.
//
// sendBatch takes at most 100 messages and 256 KB per call. Within
// bulk_import_orders' limits (1,000 rows, 100 KB of CSV) an import is at most
// about 40 messages and well under 256 KB, so this is one call in practice;
// the loop is there so a later change to the limits can't break the send.

/**
 * The queues' names, as wrangler.jsonc names them. The consumer tells them
 * apart by name. Step 18: each environment has its own queues, so the names
 * start with that environment's RESOURCE_PREFIX (a var in wrangler.jsonc);
 * test/environments.test.ts checks that the config follows them.
 */
export const ORDER_IMPORTS_QUEUE = `${env.RESOURCE_PREFIX}-order-imports`;
export const ORDER_IMPORTS_DLQ = `${env.RESOURCE_PREFIX}-order-imports-dlq`;

const MAX_MESSAGES_PER_SEND = 100;
// Under the 256 KB limit, leaving room for the queue's own data on each message.
const MAX_BYTES_PER_SEND = 200_000;
const PER_MESSAGE_OVERHEAD = 100;

export function sendImportMessages(messages: ImportMessage[]): Promise<void> {
  // Step 17: one span per import's send, named for the queue, with how many messages.
  return inSpan(
    "queue.send",
    { "messaging.system": "cloudflare_queues", "messaging.destination.name": ORDER_IMPORTS_QUEUE, "messaging.batch.message_count": messages.length },
    () => sendInChunks(messages),
  );
}

async function sendInChunks(messages: ImportMessage[]): Promise<void> {
  const encoder = new TextEncoder();
  let chunk: MessageSendRequest<ImportMessage>[] = [];
  let bytes = 0;
  for (const body of messages) {
    const size = encoder.encode(JSON.stringify(body)).length + PER_MESSAGE_OVERHEAD;
    if (chunk.length > 0 && (chunk.length === MAX_MESSAGES_PER_SEND || bytes + size > MAX_BYTES_PER_SEND)) {
      await env.ORDER_IMPORTS.sendBatch(chunk);
      chunk = [];
      bytes = 0;
    }
    // "json": the consumer gets the object back, not a string to parse.
    chunk.push({ body, contentType: "json" });
    bytes += size;
  }
  if (chunk.length > 0) await env.ORDER_IMPORTS.sendBatch(chunk);
}
