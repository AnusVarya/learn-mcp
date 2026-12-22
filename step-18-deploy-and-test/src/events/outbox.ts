import type { Db } from "../db/client";
import type { TenantEnvelope } from "../tenant/keys";
import { EVENTS, type EventName, type SalesEvent } from "./definitions";

// The events table (migration 0017), and the only code that queries it. It is
// the outbox: an event is written in the same transaction as the order that
// caused it, and published afterwards from here (consumer.ts).
//
// Every query filters by org_id itself, as well as running under row-level
// security, like every other query on a business table.

/** An event with its place in its company's series. The place is ours: a client sees it only inside a cursor. */
export type StoredEvent = SalesEvent & { seq: number };

/** An event about to be recorded. `subject` is what it's about: the same name and subject are recorded once. */
export type NewEvent = { [N in EventName]: { name: N; subject: string; data: Extract<SalesEvent, { name: N }>["data"] } }[EventName];

/**
 * Records an event in the caller's transaction. Returns false if this event was
 * already recorded (the same order, or the same month and target).
 *
 * Call it only after createOrder in the same transaction: that takes the
 * company's order lock, which is what keeps seq in commit order with no gaps.
 */
export async function recordEvent(db: Db, tenant: TenantEnvelope, event: NewEvent): Promise<boolean> {
  const { rows } = await db.query(
    `INSERT INTO public.events (org_id, seq, name, subject, data, user_id, request_id)
     SELECT $1::text, coalesce(max(seq), 0) + 1, $2::text, $3::text, $4::jsonb, $5::text, $6::text FROM public.events WHERE org_id = $1
     ON CONFLICT (org_id, name, subject) DO NOTHING
     RETURNING seq`,
    [tenant.orgId, event.name, event.subject, JSON.stringify(event.data), tenant.userId, tenant.requestId],
  );
  return rows.length > 0;
}

type Row = { seq: string; event_id: string; name: EventName; occurred_at: Date; data: unknown };

/** A row as an event. The payload is parsed again, so a field its schema doesn't have never goes out. */
function toEvent(row: Row): StoredEvent {
  return {
    seq: Number(row.seq), // bigint arrives as text
    eventId: row.event_id,
    name: row.name,
    timestamp: row.occurred_at.toISOString(),
    data: EVENTS[row.name].data.parse(row.data),
  } as StoredEvent; // name and data are from the same entry, which TypeScript can't see
}

/** The company's newest event's number, or 0 if it has none. */
export async function latestSeq(db: Db, orgId: string): Promise<number> {
  const { rows } = await db.query<{ seq: string }>("SELECT coalesce(max(seq), 0)::text AS seq FROM public.events WHERE org_id = $1", [orgId]);
  return Number(rows[0]!.seq); // an aggregate always returns one row
}

/** The newest event from before `time`, or 0. Where a reader that may only go back that far has to start. */
export async function lastSeqBefore(db: Db, orgId: string, time: Date): Promise<number> {
  const { rows } = await db.query<{ seq: string }>(
    "SELECT coalesce(max(seq), 0)::text AS seq FROM public.events WHERE org_id = $1 AND occurred_at < $2",
    [orgId, time],
  );
  return Number(rows[0]!.seq);
}

export type EventRange = {
  /** Only events after this one, up to and including `upTo`. */
  after: number;
  upTo: number;
  limit: number;
  /** Only this kind, and for orders only those of at least minTotal. */
  name?: EventName;
  minTotal?: number;
};

/** The company's events in that range, oldest first. */
export async function eventsAfter(db: Db, orgId: string, { after, upTo, limit, name, minTotal }: EventRange): Promise<StoredEvent[]> {
  const { rows } = await db.query<Row>(
    // ORDER BY e.seq, the number: plain "seq" would mean the text in the list above, where 10 comes before 9.
    `SELECT e.seq::text, e.event_id::text, e.name, e.occurred_at, e.data FROM public.events AS e
     WHERE e.org_id = $1 AND e.seq > $2 AND e.seq <= $3
       AND ($4::text IS NULL OR e.name = $4)
       AND ($5::numeric IS NULL OR (e.data->>'total')::numeric >= $5)
     ORDER BY e.seq LIMIT $6`,
    [orgId, after, upTo, name ?? null, minTotal ?? null, limit],
  );
  return rows.map(toEvent);
}

/** The company's newest events since a time, up to and including `upTo`, newest first. */
export async function newestEvents(
  db: Db,
  orgId: string,
  { upTo, since, limit, name }: { upTo: number; since: Date; limit: number; name?: EventName },
): Promise<StoredEvent[]> {
  const { rows } = await db.query<Row>(
    `SELECT e.seq::text, e.event_id::text, e.name, e.occurred_at, e.data FROM public.events AS e
     WHERE e.org_id = $1 AND e.seq <= $2 AND e.occurred_at >= $3
       AND ($4::text IS NULL OR e.name = $4)
     ORDER BY e.seq DESC LIMIT $5`,
    [orgId, upTo, since, name ?? null, limit],
  );
  return rows.map(toEvent);
}

/** One event, or null if the company has no such event. */
export async function eventAt(db: Db, orgId: string, seq: number): Promise<StoredEvent | null> {
  return (await eventsAfter(db, orgId, { after: seq - 1, upTo: seq, limit: 1 }))[0] ?? null;
}

/** Whether any of the company's events still has to be published. */
export async function hasUnpublished(db: Db, orgId: string): Promise<boolean> {
  const { rows } = await db.query("SELECT 1 FROM public.events WHERE org_id = $1 AND published_at IS NULL LIMIT 1", [orgId]);
  return rows.length > 0;
}

/** Marks everything up to `upTo` published. Doing it twice changes nothing. */
export async function markPublished(db: Db, orgId: string, upTo: number): Promise<void> {
  await db.query("UPDATE public.events SET published_at = now() WHERE org_id = $1 AND seq <= $2 AND published_at IS NULL", [orgId, upTo]);
}
