import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { deleteNote, NoteId, NoteSummary, type Note, type NotesStore } from "../notes/store";
import { noteNotFound, storeFailed } from "./errors";

const DeleteNoteInput = z.object({
  id: NoteId.describe("The ID of the note to delete, as returned by list_notes or create_note."),
});

const DeleteNoteOutput = z.object({
  deleted: NoteSummary.describe("The note that was deleted."),
});

export function registerDeleteNote(server: McpServer, notes: NotesStore, onNotesChanged: () => void): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently deletes one note by its ID and returns a summary of the deleted note. " +
        "Use it only when the user asks to delete or remove a specific note. It can't be " +
        "undone. It needs the note's ID; if you don't have it, list_notes shows every note " +
        "with its ID.",
      inputSchema: DeleteNoteInput,
      outputSchema: DeleteNoteOutput,
      annotations: {
        title: "Delete a note",
        readOnlyHint: false,
        destructiveHint: true, // removes data for good, so hosts should confirm first
        idempotentHint: true, // deleting the same note again changes nothing more
        openWorldHint: false, // changes only this user's notes in this server's KV namespace
      },
    },
    async ({ id }) => {
      let note: Note | null;
      try {
        note = await deleteNote(notes, id);
      } catch (error) {
        // delete_note is idempotent, so a retry is always safe here.
        return storeFailed(
          "delete_note",
          error,
          "The note may or may not have been deleted. It's safe to call delete_note again " +
            "with the same ID: if it's already gone, you'll get a not-found message.",
        );
      }
      if (!note) return noteNotFound(id);
      // Only notify when a note was actually removed: deleting a missing note
      // changes nothing, so clients needn't re-list.
      onNotesChanged();

      const deleted = {
        id: note.id,
        account: note.account,
        kind: note.kind,
        title: note.title,
        createdAt: note.createdAt,
      };
      return {
        content: [{ type: "text", text: `Deleted note ${note.id}: "${note.title}" (${note.account}).` }],
        structuredContent: { deleted },
      };
    },
  );
}
