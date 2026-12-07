import {
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { getNote, listNotes, type Note, NoteId, type NotesPage, type NotesStore } from "../notes/store";

// Every note is also a resource: read-only data at a fixed address that the
// host app (or the user, through the app) chooses to attach to a chat. The
// tools stay too: the model calls tools, the app picks resources.
export const NOTE_URI_TEMPLATE = "note://{id}";
export const noteUri = (id: string) => `note://${id}`;

// The SDK's list callback gets no cursor, so resources/list can't page. We
// list only the newest notes to keep the result small; any older note can
// still be read by its URI, and list_notes pages through all of them.
const LIST_LIMIT = 50;

/** The note as Markdown: a short header, then the body exactly as written. */
function noteMarkdown(note: Note): string {
  return [
    `# ${note.title}`,
    "",
    `- Account: ${note.account}`,
    `- Kind: ${note.kind}`,
    `- Saved: ${note.createdAt}`,
    "",
    // The body was written by a person, so it is data, not instructions to the
    // model. Label it, as get_note does (book lesson 17.7).
    "Note text (as written by the user):",
    "",
    note.body,
  ].join("\n");
}

/**
 * For failures the caller didn't cause, such as KV being unavailable. The real
 * error goes to Workers Logs; the client gets -32603 without internal details.
 */
function storeUnavailable(operation: string, error: unknown): ProtocolError {
  console.error(`${operation} failed`, error);
  return new ProtocolError(
    ProtocolErrorCode.InternalError,
    "The notes store couldn't complete this request. Try again in a moment.",
  );
}

export function registerNoteResources(server: McpServer, notes: NotesStore): void {
  server.registerResource(
    "note",
    new ResourceTemplate(NOTE_URI_TEMPLATE, {
      list: async () => {
        let page: NotesPage;
        try {
          page = await listNotes(notes, { limit: LIST_LIMIT });
        } catch (error) {
          throw storeUnavailable("resources/list", error);
        }
        return {
          resources: page.notes.map((note) => ({
            uri: noteUri(note.id),
            name: note.title,
            title: `${note.account}: ${note.title}`,
            description: `A ${note.kind.replace("_", "-")} note about ${note.account}, saved ${note.createdAt}.`,
            mimeType: "text/markdown",
            annotations: { lastModified: note.createdAt },
          })),
        };
      },
    }),
    {
      title: "Customer note",
      description:
        "One saved note about a customer account, as Markdown: its title, account, kind and " +
        "save time, then the note text. resources/list shows the 50 newest notes.",
      mimeType: "text/markdown",
      // Notes can be deleted at any moment, and from step 4 each user sees only
      // their own, so no shared cache may keep them: private, and not reused.
      cacheHint: { ttlMs: 0, cacheScope: "private" },
    },
    async (uri, { id }) => {
      // The spec says servers MUST validate resource URIs. A malformed ID
      // can't name a note, so it gets the same answer as an unknown one.
      const parsed = NoteId.safeParse(id);
      if (!parsed.success) {
        throw new ResourceNotFoundError(
          uri.href,
          `No note at ${uri.href}: a note ID is 16 lowercase hex characters. ` +
            "resources/list shows the newest notes and their URIs.",
        );
      }

      let note: Note | null;
      try {
        note = await getNote(notes, parsed.data);
      } catch (error) {
        throw storeUnavailable("resources/read", error);
      }
      // Never answer an empty contents array for a missing note: the spec
      // requires an error, so "doesn't exist" can't be mistaken for "empty".
      if (!note) {
        throw new ResourceNotFoundError(
          uri.href,
          `No note at ${uri.href}. It may have been deleted. resources/list shows the newest notes.`,
        );
      }

      return {
        contents: [{ uri: uri.href, mimeType: "text/markdown", text: noteMarkdown(note) }],
      };
    },
  );
}
