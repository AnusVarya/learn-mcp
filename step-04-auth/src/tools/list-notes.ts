import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { listNotes, NoteSummary, type NotesPage, type NotesStore } from "../notes/store";
import { storeFailed, toolError } from "./errors";

const ListNotesInput = z.object({
  limit: z
    .number({ error: "limit must be a whole number from 1 to 50." })
    .int("limit must be a whole number from 1 to 50.")
    .min(1, "limit must be at least 1.")
    .max(50, "limit can be at most 50. Use nextCursor to get more notes.")
    .default(20)
    .describe("How many notes to return, from 1 to 50. Defaults to 20."),
  cursor: z
    .string({ error: "cursor must be the nextCursor string from an earlier list_notes result." })
    .min(1, "cursor can't be empty. Leave it out to start from the newest note.")
    .max(1024, "That isn't a valid cursor. Leave it out to start from the newest note.")
    .optional()
    .describe(
      "The nextCursor value from an earlier list_notes result, to get the next page. " +
        "Leave it out to start from the newest note.",
    ),
});

const ListNotesOutput = z.object({
  notes: z.array(NoteSummary).describe("The notes on this page, newest first, without their bodies."),
  nextCursor: z
    .string()
    .nullable()
    .describe("Pass this as cursor to get the next page. Null when there are no more notes."),
});

export function registerListNotes(server: McpServer, notes: NotesStore): void {
  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "Lists the notes this user has saved about customer accounts (each user sees only " +
        "their own), newest first, with each note's ID, " +
        "account, kind, title and creation time, but not its body. Use it when the user wants " +
        "to see or browse their notes, or when you need a note's ID for get_note or " +
        "delete_note. Returns up to `limit` notes; when nextCursor is not null, more notes " +
        "exist. A note saved in the last minute may not be listed yet.",
      inputSchema: ListNotesInput,
      outputSchema: ListNotesOutput,
      annotations: {
        title: "List notes",
        readOnlyHint: true, // only reads
        destructiveHint: false,
        idempotentHint: true, // reading twice changes nothing
        openWorldHint: false, // reads only this user's notes in this server's KV namespace
      },
    },
    async ({ limit, cursor }) => {
      let page: NotesPage;
      try {
        page = await listNotes(notes, { limit, cursor });
      } catch (error) {
        // With a cursor, the likely cause is a cursor KV doesn't recognise, and
        // the fix is to start again. Without one, KV itself failed.
        if (cursor) {
          console.error("list_notes failed with a cursor", error);
          return toolError(
            "Couldn't read that page of notes; the cursor may be invalid or out of date. " +
              "Call list_notes again without a cursor to start from the newest note.",
          );
        }
        return storeFailed(
          "list_notes",
          error,
          "Nothing was changed. Try list_notes again in a moment; if it keeps failing, " +
            "tell the user their notes are unavailable right now.",
        );
      }

      const lines = page.notes.map(
        (note) => `- ${note.id} · ${note.account} · ${note.kind} · ${note.title} (${note.createdAt})`,
      );
      const text =
        page.notes.length === 0
          ? cursor
            ? "No more notes."
            : "There are no notes yet."
          : [
              `${page.notes.length} note(s), newest first:`,
              ...lines,
              ...(page.nextCursor ? ["More notes exist: pass nextCursor as cursor to see them."] : []),
            ].join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: { notes: page.notes, nextCursor: page.nextCursor },
      };
    },
  );
}
