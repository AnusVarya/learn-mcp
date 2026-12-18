import * as z from "zod";
import { TenantEnvelope } from "../tenant/keys";

// What one message on the learn-mcp-step-16-events queue holds. Every one carries the
// step 7 tenant envelope, and the consumer parses it with this schema first:
// a queue message is input like any other.
//
// No message holds an event's payload, a callback URL or a secret. They are
// read when they're needed, for the company in the envelope, so a message that
// waited an hour can't send something the subscriber has since lost the right to.

export const EventMessage = z.discriminatedUnion("kind", [
  // Offer the company's new events to its subscribers. It names no event: it
  // means "look in the outbox", so one message can stand in for another that
  // was lost. The envelope is whoever caused the event.
  z.object({ v: z.literal(1), kind: z.literal("publish"), tenant: TenantEnvelope }),
  // The same, but only if something was left unpublished. From the hourly
  // sweep, under its own name because no person is behind it.
  z.object({ v: z.literal(1), kind: z.literal("sweep"), tenant: TenantEnvelope }),
  // Send one event to one subscription. Here the envelope's user is the
  // subscriber, so their membership is what gets checked again.
  z.object({
    v: z.literal(1),
    kind: z.literal("deliver"),
    tenant: TenantEnvelope,
    subscriptionId: z.string().min(1).max(100),
    seq: z.number().int().positive(),
  }),
]);
export type EventMessage = z.infer<typeof EventMessage>;
