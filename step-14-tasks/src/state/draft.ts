import * as z from "zod";

// The draft order a user builds over several messages, kept in their UserState
// object (src/state/user-state.ts). It holds names and quantities only: the
// customer and products are looked up, and prices fixed, when submit_draft
// creates the order in Neon, with the same checks as create_order.

/** The same limits as create_order, so a draft that fits can always be submitted. */
export const MAX_DRAFT_LINES = 50;
export const MAX_DRAFT_QUANTITY = 10_000;

/** A draft nobody has changed for this long is cleared by UserState's alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

/** How long a submit holds the draft: longer than a slow Neon write, short enough that a crash frees it soon. */
export const SUBMIT_LOCK_MS = 2 * 60 * 1000;

export const DraftLine = z.object({
  product: z.string().trim().min(1).max(100),
  quantity: z.number().int().min(1).max(MAX_DRAFT_QUANTITY),
});
export type DraftLine = z.infer<typeof DraftLine>;

/** What's stored. Parsed on every read, so a bad value is caught rather than passed on. */
export const Draft = z.object({
  customer: z.string().nullable(),
  order_date: z.string().nullable(),
  lines: z.array(DraftLine).max(MAX_DRAFT_LINES),
  updatedAt: z.number(),
  /** Set while submit_draft is creating the order: other changes wait until it ends or expires. */
  submitting: z.object({ token: z.string(), until: z.number() }).nullable(),
});
export type Draft = z.infer<typeof Draft>;

/** What add_to_draft asks for, checked again inside the object because RPC arguments cross a boundary. */
export const DraftChange = z.object({
  customer: z.string().trim().min(1).max(254).optional(),
  order_date: z.iso.date().optional(),
  lines: z.array(DraftLine).max(MAX_DRAFT_LINES),
});
export type DraftChange = z.infer<typeof DraftChange>;

/** The order a draft last became, so a repeated submit can say so. */
export type LastOrder = { orderId: string; at: number };

export type DraftResult = { ok: true; draft: Draft } | { ok: false; reason: string };
export type ViewResult = { ok: true; draft: Draft | null; lastOrder: LastOrder | null } | { ok: false; reason: string };
export type ClearResult = { ok: true; cleared: boolean } | { ok: false; reason: string };
export type BeginSubmitResult = { ok: true; token: string; draft: Draft } | { ok: false; reason: string };
