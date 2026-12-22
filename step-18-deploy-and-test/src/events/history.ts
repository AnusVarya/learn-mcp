import type { Db } from "../db/client";
import type { EventName } from "./definitions";
import { eventsAfter, lastSeqBefore, latestSeq, newestEvents, type StoredEvent } from "./outbox";

// Reading events back, and the cursors that say where a reader had got to.
// events/poll and list_recent_events share this, so both give the same events,
// with the same IDs, in the same order. A client can move from one to the other.

/** How far back anyone may read. Older events stay in Neon, but aren't replayed. */
const REPLAY_MS = 7 * 24 * 60 * 60 * 1000;

/** A cursor says only "after event n of your company", so it needs no seal: row-level security decides whose events those are. */
export const encodeCursor = (seq: number): string => btoa(`after:${seq}`);

function decodeCursor(cursor: string): number | null {
  try {
    const seq = /^after:(\d{1,15})$/.exec(atob(cursor))?.[1];
    return seq === undefined ? null : Number(seq);
  } catch {
    return null;
  }
}

/** Where a reader starts. `truncated` tells it that it may have missed something. */
export async function startingPoint(db: Db, orgId: string, cursor: string | null | undefined, maxAgeMs?: number) {
  const latest = await latestSeq(db, orgId);
  if (cursor === null || cursor === undefined) return { after: latest, latest, truncated: false }; // from now on
  const seq = decodeCursor(cursor);
  // Not one of ours, or from a database that has since been reset: start again from now, and say so.
  if (seq === null || seq > latest) return { after: latest, latest, truncated: true };
  const tooOld = await lastSeqBefore(db, orgId, new Date(Date.now() - Math.min(maxAgeMs ?? REPLAY_MS, REPLAY_MS)));
  return tooOld > seq ? { after: tooOld, latest, truncated: true } : { after: seq, latest, truncated: false };
}

export type Page = {
  /** Oldest first. */
  events: StoredEvent[];
  /** Pass it back to get only what happened later. */
  cursor: string;
  hasMore: boolean;
  truncated: boolean;
};

type Wanted = { name?: EventName; minTotal?: number; limit: number };

/** What happened after a cursor, oldest first, a page at a time. With no cursor: nothing yet, only where to start. */
export async function readAfter(db: Db, orgId: string, cursor: string | null | undefined, { limit, name, minTotal }: Wanted, maxAgeMs?: number): Promise<Page> {
  const { after, latest, truncated } = await startingPoint(db, orgId, cursor, maxAgeMs);
  // One more than asked for, to know whether there are any left.
  const found = after === latest ? [] : await eventsAfter(db, orgId, { after, upTo: latest, limit: limit + 1, name, minTotal });
  const hasMore = found.length > limit;
  const events = found.slice(0, limit);
  // With nothing left, move past the events that weren't wanted too.
  return { events, cursor: encodeCursor(hasMore ? events.at(-1)!.seq : latest), hasMore, truncated };
}

/** The last few events of the past week, for someone who hasn't asked before. */
export async function readNewest(db: Db, orgId: string, { limit, name }: Omit<Wanted, "minTotal">): Promise<Page> {
  const upTo = await latestSeq(db, orgId);
  const newest = await newestEvents(db, orgId, { upTo, since: new Date(Date.now() - REPLAY_MS), limit, name });
  return { events: newest.reverse(), cursor: encodeCursor(upTo), hasMore: false, truncated: false };
}
