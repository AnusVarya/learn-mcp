import { env } from "cloudflare:workers";
import { findMembership, listMemberIds } from "../auth/membership";
import { forTenant, type TenantContext as DbTenant } from "../db/client";
import { logSafely } from "../db/safe-error";
import { retryDelay } from "../imports/consumer";
import type { Due } from "../state/subscriptions";
import { userState } from "../state/user-state-stub";
import type { TenantEnvelope } from "../tenant/keys";
import { lookupPlacement } from "../tenant/router";
import { allowedHosts, checkCallbackUrl } from "./callback-url";
import { webhookIdFor } from "./dialect";
import { encodeCursor } from "./history";
import { EventMessage } from "./messages";
import { eventAt, eventsAfter, hasUnpublished, latestSeq, markPublished } from "./outbox";
import { EVENTS_DLQ, EVENTS_QUEUE, sendEventMessages } from "./queue";
import { isServiceIdentity, SWEEP_USER } from "./sweep";
import { post } from "./webhook";

// The consumer of the events queue (step 15). Two kinds of work:
//
//   publish: offer a company's new events to its subscribers, and queue one
//            "deliver" message for each event a subscription wants.
//   deliver: send one event to one subscriber's callback URL.
//
// They are apart so that each delivery fails and retries on its own: one
// client that's slow or down holds up neither the tool call that caused the
// event nor anyone else's delivery.
//
// Only the same company can ever be reached. The company comes from the
// envelope; the events are read in its own transaction, under row-level
// security; the people are its members in D1 right now; and each one's
// subscriptions are in an object named after that company and that person.

const EVENTS_PER_READ = 100;
const MEMBERS_AT_ONCE = 20;

export const isEventQueue = (queue: string) => queue === EVENTS_QUEUE || queue === EVENTS_DLQ;

/** Called by queue() in src/index.ts for every batch from either events queue. */
export async function handleEventQueue(batch: MessageBatch<unknown>): Promise<void> {
  // At the same time, unlike imports: most of a delivery is waiting for someone else's server.
  await Promise.all(
    batch.messages.map(async (message) => {
      const parsed = EventMessage.safeParse(message.body);
      if (!parsed.success) {
        // It would be unreadable next time too. The event itself is still in the outbox.
        console.error({ event: "events.unreadable", queue: batch.queue, issues: parsed.error.issues.length });
        return message.ack();
      }
      try {
        const done = batch.queue === EVENTS_DLQ ? await giveUp(parsed.data) : await handle(parsed.data);
        if (done) return message.ack();
      } catch (error) {
        logSafely(`${batch.queue}: ${parsed.data.kind} failed (attempt ${message.attempts})`, error);
      }
      message.retry({ delaySeconds: retryDelay(message.attempts) });
    }),
  );
}

/** Returns whether the message is finished with. False, or an error, means try it again later. */
async function handle(message: EventMessage): Promise<boolean> {
  // Step 16: who may send which message. The hourly sweep runs as its own
  // service identity, which may only ask for recorded events to be offered
  // again (src/events/sweep.ts); a person's work can't run under it, and a
  // sweep can't run under a person's name. Settled, not retried: it would be
  // refused the same way next time.
  const { orgId, userId } = message.tenant;
  if (message.kind === "sweep" ? userId !== SWEEP_USER : isServiceIdentity(userId)) {
    console.error({ event: "events.identity_refused", kind: message.kind, orgId, actor: userId });
    return true;
  }
  if (message.kind === "sweep") console.log({ event: "events.sweep", orgId, actor: SWEEP_USER, actor_kind: "service" });
  if (message.kind === "deliver") return deliver(message);
  await publish(message.tenant, { onlyIfWaiting: message.kind === "sweep" });
  return true;
}

/** The company's database, chosen by the step 7 tenant router, never by the message. */
async function companyDatabase(orgId: string): Promise<DbTenant> {
  return { orgId, database: (await lookupPlacement(orgId)).database };
}

/**
 * Offers the company's events to its subscribers. Safe to run twice, or twice
 * at once: each subscription remembers the last event it was offered.
 */
async function publish(cause: TenantEnvelope, { onlyIfWaiting }: { onlyIfWaiting: boolean }): Promise<void> {
  const { orgId, requestId } = cause;
  const db = await companyDatabase(orgId);
  if (onlyIfWaiting && !(await forTenant(db, (q) => hasUnpublished(q, orgId)))) return;

  // First how far to go, then who is subscribed. Anyone who subscribes after
  // this starts from a later event, or has a publish of their own on its way.
  const upTo = await forTenant(db, (q) => latestSeq(q, orgId));
  if (upTo === 0) return;

  const subscribers: Array<{ person: TenantEnvelope; seen: number }> = [];
  const members = await listMemberIds(env.AUTH_DB, orgId);
  for (let i = 0; i < members.length; i += MEMBERS_AT_ONCE) {
    const found = await Promise.all(
      members.slice(i, i + MEMBERS_AT_ONCE).map(async (userId) => {
        const person = { orgId, userId, requestId };
        const seen = await userState(person).oldestSeen(person);
        return seen === null ? [] : [{ person, seen }];
      }),
    );
    subscribers.push(...found.flat());
  }

  if (subscribers.length > 0) {
    let after = Math.min(...subscribers.map((s) => s.seen));
    // At least once, even with nothing new: an earlier attempt may have stopped
    // after offering an event and before queueing its delivery.
    do {
      const events = after < upTo ? await forTenant(db, (q) => eventsAfter(q, orgId, { after, upTo, limit: EVENTS_PER_READ })) : [];
      for (const { person } of subscribers) {
        const due = await userState(person).offer(person, events);
        if (due.length === 0) continue;
        await sendEventMessages(due.map(({ subscriptionId, seq }: Due) => ({ v: 1, kind: "deliver", tenant: person, subscriptionId, seq })));
        await userState(person).markQueued(person, due);
      }
      after = events.at(-1)?.seq ?? upTo;
    } while (after < upTo);
  }

  // Only now: if anything above failed, the events are still unpublished.
  await forTenant(db, (q) => markPublished(q, orgId, upTo), { write: true });
}

type Delivery = Extract<EventMessage, { kind: "deliver" }>;

async function deliver({ tenant: person, subscriptionId, seq }: Delivery): Promise<boolean> {
  const { orgId, userId } = person;
  const state = userState(person);

  // Authority at run time: this may be running long after they subscribed.
  if (!(await findMembership(env.AUTH_DB, userId, orgId))) {
    await state.dropSubscriptions(person);
    console.log({ event: "events.subscriber_gone", orgId, subscriptionId });
    return true;
  }
  // Null: unsubscribed, expired, or this event is already settled (a repeated message).
  const delivery = await state.beginDelivery(person, subscriptionId, seq);
  if (!delivery) return true;
  // Come back later: by then that attempt has settled it, or it needs another.
  if (delivery === "busy") return false;

  const settle = async (outcome: string) => {
    await state.settle(person, subscriptionId, seq);
    console.log({ event: "events.delivery", orgId, subscriptionId, seq, outcome });
    return true;
  };

  // Checked again now: the host may have been taken off the list since.
  const checked = checkCallbackUrl(delivery.url, allowedHosts(env.EVENT_CALLBACK_HOSTS));
  if (!checked.ok) return settle("refused");

  const db = await companyDatabase(orgId);
  const stored = await forTenant(db, (q) => eventAt(q, orgId, seq));
  if (!stored) return settle("missing");

  const { seq: _seq, ...event } = stored;
  const result = await post({
    url: checked.url,
    secrets: delivery.secrets,
    webhookId: webhookIdFor(event, delivery.webhookId, delivery.draft),
    subscriptionId,
    body: { ...event, cursor: encodeCursor(delivery.cursor) },
  });
  if (result.ok) {
    await result.response.body?.cancel(); // only the status matters
    return settle("delivered");
  }
  if (result.final) return settle(result.error);
  console.warn({ event: "events.delivery_failed", orgId, subscriptionId, seq, error: result.error });
  await state.endAttempt(person, subscriptionId, seq);
  return false;
}

/**
 * A message that ran out of retries. A delivery is given up on, so the
 * subscriber's place can move on; the event can still be read with events/poll. A
 * publish needs nothing: its events are still unpublished, and the next
 * publish or the hourly sweep finds them.
 */
async function giveUp(message: EventMessage): Promise<boolean> {
  console.error({ event: "events.gave_up", kind: message.kind, orgId: message.tenant.orgId });
  if (message.kind === "deliver") await userState(message.tenant).settle(message.tenant, message.subscriptionId, message.seq);
  return true;
}
