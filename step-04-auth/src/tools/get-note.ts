import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { getNote, Note, NoteId, type NotesStore } from "../notes/store";
import { noteNotFound, storeFailed } from "./errors";

const GetNoteInput = z.object({
  id: NoteId.describe("The ID of the note to read, as returned by list_notes or create_note."),
});

export function registerGetNote(server: McpServer, notes: NotesStore): void {
  server.registerTool(
    "get_note",
    {
      title: "Read a note",
      description:
        "Returns one note in full, including its body, by its ID. Use it when the user wants " +
        "to read what a specific note says. It needs the note's ID; if you don't have it, " +
        "list_notes shows every note with its ID.",
      inputSchema: GetNoteInput,
      outputSchema: Note,
      annotations: {
        title: "Read a note",
        readOnlyHint: true, // only reads
        destructiveHint: false,
        idempotentHint: true, // reading twice changes nothing
        openWorldHint: false, // reads only this user's notes in this server's KV namespace
      },
    },
    async ({ id }) => {
      let note: Note | null;
      try {
        note = await getNote(notes, id);
      } catch (error) {
        return storeFailed(
          "get_note",
          error,
          "Nothing was changed. Try get_note again in a moment; if it keeps failing, " +
            "tell the user this note can't be read right now.",
        );
      }
      if (!note) return noteNotFound(id);

      // The body was written by a person, so it is data, not instructions to
      // the model. It's labelled as such in the text, and kept in its own
      // field in the structured content (book lesson 17.7).
      return {
        content: [
          {
            type: "text",
            text:
              `${note.title}\nAccount: ${note.account} · Kind: ${note.kind} · Saved: ${note.createdAt}\n` +
              `Note text (as written by the user):\n${note.body}`,
          },
        ],
        structuredContent: note,
      };
    },
  );
}
