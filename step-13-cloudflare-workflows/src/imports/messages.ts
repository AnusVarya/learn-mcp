import * as z from "zod";
import { TenantEnvelope } from "../tenant/keys";
import { FIELD_LIMITS, type ImportRow, MAX_IMPORT_ROWS, ROWS_PER_MESSAGE } from "./plan";

// What one message on the learn-mcp-step-13-order-imports queue holds. The
// producer (bulk_import_orders) builds it; the consumer parses it with this
// same schema before doing anything, because a queue message is input like
// any other.
//
// The company and user are only in `tenant`, the step 7 tenant envelope,
// built from the verified request (tenantEnvelope(tenant)). The rows never
// carry a company: the file can't choose one (src/imports/plan.ts).
//
// `v` is the message format's version. Messages can wait in the queue (and
// in the dead-letter queue) while a new version of the Worker is deployed, so
// a consumer must be able to tell which format it's reading.

export const ImportRowMessage = z.object({
  row: z.number().int().min(1).max(MAX_IMPORT_ROWS),
  order_ref: z.string().min(1).max(FIELD_LIMITS.order_ref),
  customer: z.string().max(FIELD_LIMITS.customer),
  order_date: z.string().max(FIELD_LIMITS.order_date),
  product: z.string().max(FIELD_LIMITS.product),
  quantity: z.string().max(FIELD_LIMITS.quantity),
});

export const ImportMessage = z.object({
  v: z.literal(1),
  tenant: TenantEnvelope,
  importId: z.uuid(),
  rows: z.array(ImportRowMessage).min(1).max(ROWS_PER_MESSAGE),
});
export type ImportMessage = z.infer<typeof ImportMessage>;

/** One message per batch of rows, each with the same envelope and import ID. */
export function importMessages(tenant: TenantEnvelope, importId: string, batches: ImportRow[][]): ImportMessage[] {
  // Parsing what we just built costs little and means a message the consumer
  // would refuse is never sent.
  return batches.map((rows) => ImportMessage.parse({ v: 1, tenant, importId, rows }));
}
