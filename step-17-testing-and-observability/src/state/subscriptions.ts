import * as z from "zod";
import { EVENT_NAMES } from "../events/definitions";

// A person's event subscriptions, kept in their UserState object (step 15).
// NOTES.md explains why there and not in one object per company.

export const MAX_SUBSCRIPTIONS = 10;
/** Events waiting for one subscription. Past this, newer ones wait in the outbox until some are settled. */
export const MAX_PENDING = 100;
/**
 * How long one attempt to send an event keeps any other from starting. Longer
 * than a POST may take (10 seconds), and shorter than the wait before a retry
 * (30), so an attempt that crashed doesn't block the next.
 */
export const SENDING_MS = 20 * 1000;
/** How long events are signed with the old secret too, after the client changes it. */
export const SECRET_OVERLAP_MS = 10 * 60 * 1000;
/** How long a callback URL that answered its challenge is trusted without another one. */
export const VERIFIED_FOR_MS = 7 * 24 * 60 * 60 * 1000;

/** What subscribing stores. Parsed again inside the object, because RPC arguments cross a boundary. */
export const NewSubscription = z.object({
  id: z.string().min(1).max(100),
  name: z.enum(EVENT_NAMES),
  filters: z.object({ min_total: z.number().optional() }),
  url: z.string().max(2048),
  secret: z.string().max(200),
  /** Whether the client follows ChatGPT's earlier draft (src/events/dialect.ts). */
  draft: z.boolean(),
  verifiedAt: z.number(),
  expiresAt: z.number(),
  /** The last event the client already has: only later ones are sent. */
  start: z.number().int().min(0),
});
export type NewSubscription = z.infer<typeof NewSubscription>;

type Pending = {
  seq: number;
  /** The message's own ID, the same on every retry. */
  webhookId: string;
  /** Whether its delivery has been queued. */
  queued: boolean;
  /** An attempt to send it is under way until then, at the latest. 0: none is. */
  sendingUntil: number;
};

export type Subscription = Omit<NewSubscription, "start"> & {
  oldSecret: { secret: string; until: number } | null;
  /** The last event it was offered, wanted or not. An event up to here that isn't pending is settled. */
  seen: number;
  pending: Pending[];
};

/** The place a client can safely resume from: everything up to here was delivered, given up on or not wanted. */
export const settledUpTo = (subscription: Subscription): number =>
  subscription.pending.length === 0 ? subscription.seen : Math.min(...subscription.pending.map((p) => p.seq)) - 1;

export type SubscribeResult = { ok: true; cursor: number } | { ok: false; reason: string };

/** An event that has to be queued for delivery. */
export type Due = { subscriptionId: string; seq: number };

/** What the consumer needs to deliver one event. */
export type Delivery = { url: string; secrets: string[]; webhookId: string; draft: boolean; cursor: number };
