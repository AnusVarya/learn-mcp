import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { createNote, LIMITS, Note, NoteKind, type NotesStore } from "../notes/store";
import { storeFailed } from "./errors";

const CreateNoteInput = z.object({
  account: z
    .string({ error: "account is required: the name of the customer the note is about." })
    .trim()
    .min(1, "account can't be empty: give the name of the customer the note is about.")
    .max(LIMITS.account, `account can be at most ${LIMITS.account} characters. Use the customer's short name.`)
    .describe("The customer account the note is about, for example 'Karachi Foods'."),
  kind: NoteKind.describe(
    "What kind of note it is: 'call' (a phone call), 'meeting' (in person or online), " +
      "'email', 'follow_up' (something promised for later) or 'other'.",
  ),
  title: z
    .string({ error: "title is required: a one-line headline for the note." })
    .trim()
    .min(1, "title can't be empty: give the note a one-line headline.")
    .max(LIMITS.title, `title can be at most ${LIMITS.title} characters. Shorten it and put the detail in body.`)
    .describe("A one-line headline, for example 'Wants a price list by Friday'."),
  body: z
    .string({ error: "body is required: the full text of the note." })
    .trim()
    .min(1, "body can't be empty: give the full text of the note.")
    .max(LIMITS.body, `body can be at most ${LIMITS.body} characters. Shorten it, or split it into several notes.`)
    .describe("The full note, in the user's words. Up to 2,000 characters."),
});

export function registerCreateNote(server: McpServer, notes: NotesStore, onNotesChanged: () => void): void {
  server.registerTool(
    "create_note",
    {
      title: "Save a note",
      description:
        "Saves a new note about a customer account and returns it with its new ID. Use it " +
        "when the user asks you to note, record, log or remember something about a customer, " +
        "such as a call, a meeting or a promised follow-up. Each call saves a separate note, " +
        "so calling it twice saves the note twice.",
      inputSchema: CreateNoteInput,
      outputSchema: Note,
      annotations: {
        title: "Save a note",
        readOnlyHint: false, // writes a new note
        destructiveHint: false, // adds data, never overwrites or removes it
        idempotentHint: false, // a repeated call saves a second copy
        openWorldHint: false, // writes only to this user's notes in this server's KV namespace
      },
    },
    async (input) => {
      let note: Note;
      try {
        note = await createNote(notes, input);
      } catch (error) {
        // create_note isn't idempotent: if the write reached KV before the
        // error, a blind retry would save the note twice. So check first.
        return storeFailed(
          "create_note",
          error,
          "The note may or may not have been saved. Call list_notes to check whether it " +
            "is there before calling create_note again, so it isn't saved twice.",
        );
      }
      // A new note is a new note:// resource, so the resource list changed.
      onNotesChanged();
      return {
        content: [{ type: "text", text: `Saved note ${note.id}: "${note.title}" (${note.account}, ${note.kind}).` }],
        structuredContent: note,
      };
    },
  );
}
