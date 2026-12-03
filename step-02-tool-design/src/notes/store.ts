import * as z from "zod";

// Everything that touches Workers KV lives in this file, so the tools only
// deal with notes and never with keys, JSON or metadata.

// The kinds of note a sales rep writes. A fixed list (an enum) instead of free
// text keeps the values consistent, so notes can be grouped reliably later.
export const NOTE_KINDS = ["call", "meeting", "email", "follow_up", "other"] as const;

// Upper limits for user-written text. They keep every note small enough for a
// model's context, and keep the list metadata under KV's 1,024-byte limit.
export const LIMITS = { account: 80, title: 100, body: 2000 } as const;

// Note IDs are 16 lowercase hex characters (see newNoteId). Every tool that
// takes an ID checks this format, so a made-up ID fails early and clearly.
// The custom messages below are what the model reads when a call is invalid,
// so each one says what to send instead (book lesson 17.3).
export const NoteId = z
  .string({ error: "Give the note's ID as a string. Call list_notes to see every note's ID." })
  .regex(
    /^[0-9a-f]{16}$/,
    "A note ID is 16 lowercase hex characters, for example '00006b2c91e04a7f'. " +
      "Call list_notes to find the right ID.",
  );

export const NoteKind = z.enum(NOTE_KINDS, {
  error: "kind must be one of 'call', 'meeting', 'email', 'follow_up' or 'other'. Use 'other' if none fits.",
});

// A note as it is stored and returned. These schemas also check what comes
// back from KV: data read from storage is validated like any other input.
export const Note = z.object({
  id: NoteId.describe("The note's ID, used by get_note and delete_note."),
  account: z.string().describe("The customer account the note is about."),
  kind: NoteKind.describe("What kind of note it is."),
  title: z.string().describe("A one-line headline for the note."),
  body: z.string().describe("The full note, as the user wrote it."),
  createdAt: z.string().describe("When the note was saved, as an ISO 8601 timestamp in UTC."),
});
export type Note = z.infer<typeof Note>;

// What list_notes returns for each note: everything except the body.
export const NoteSummary = Note.omit({ body: true });
export type NoteSummary = z.infer<typeof NoteSummary>;

// The summary fields are also saved as KV metadata on each key, so listing
// notes reads one list call instead of fetching every note's value.
const NoteMetadata = NoteSummary.omit({ id: true });

const KEY_PREFIX = "note:";
const noteKey = (id: string) => `${KEY_PREFIX}${id}`;

// KV returns keys in sorted order and has no "newest first" option. So an ID
// starts with the time counted *down* from a far-future value: a newer note
// gets a smaller number and is listed first. The last 4 hex characters are
// random, so two notes saved in the same millisecond still get different IDs.
const MAX_TIME = 0xffff_ffff_ffff; // 12 hex digits of milliseconds, around the year 10889
export function newNoteId(now = Date.now()): string {
  const countdown = (MAX_TIME - now).toString(16).padStart(12, "0");
  const random = Array.from(crypto.getRandomValues(new Uint8Array(2)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return countdown + random;
}

export async function createNote(
  kv: KVNamespace,
  input: Pick<Note, "account" | "kind" | "title" | "body">,
): Promise<Note> {
  const note: Note = { id: newNoteId(), ...input, createdAt: new Date().toISOString() };
  const metadata = {
    account: note.account,
    kind: note.kind,
    title: note.title,
    createdAt: note.createdAt,
  };
  await kv.put(noteKey(note.id), JSON.stringify(note), { metadata });
  return note;
}

/** Returns the note, or null if no note has this ID. */
export async function getNote(kv: KVNamespace, id: string): Promise<Note | null> {
  const stored = await kv.get(noteKey(id), "json");
  if (stored === null) return null;
  const note = Note.safeParse(stored);
  // A stored note that doesn't match the schema is a server problem, not the
  // caller's: throw, and let the tool log it and answer with a safe message.
  if (!note.success) throw new Error(`Stored note ${id} doesn't match the Note schema: ${note.error.message}`);
  return note.data;
}

export type NotesPage = { notes: NoteSummary[]; nextCursor: string | null };

export async function listNotes(
  kv: KVNamespace,
  options: { limit: number; cursor?: string | undefined },
): Promise<NotesPage> {
  const page = await kv.list({ prefix: KEY_PREFIX, limit: options.limit, cursor: options.cursor });
  // Skip any key whose metadata doesn't match the schema instead of failing
  // the whole page because of one bad entry.
  const notes = page.keys.flatMap((key) => {
    const metadata = NoteMetadata.safeParse(key.metadata);
    return metadata.success ? [{ id: key.name.slice(KEY_PREFIX.length), ...metadata.data }] : [];
  });
  return { notes, nextCursor: page.list_complete ? null : page.cursor };
}

/** Deletes the note and returns what was deleted, or null if it didn't exist. */
export async function deleteNote(kv: KVNamespace, id: string): Promise<Note | null> {
  const note = await getNote(kv, id);
  if (note) await kv.delete(noteKey(id));
  return note;
}
