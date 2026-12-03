import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListNotes } from "./tools/list-notes";
import { registerNoteResources } from "./resources/notes";
import { registerSummarizeNotes } from "./prompts/summarize-notes";

export type ServerOptions = {
  /**
   * Called after a note is created or deleted, so clients can be told the
   * resource list changed. It comes from the handler in index.ts, which
   * outlives this per-request server.
   */
  onNotesChanged: () => void;
};

// The factory createMcpHandler calls on every request. Everything a request
// needs is created inside this function, so nothing about one request can
// leak into another through module scope.
export function createServer(options: ServerOptions): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-03", version: "0.1.0" });

  // The notes live in Workers KV, never in this Worker's memory. Cloudflare
  // runs many copies of the Worker and may start or stop them at any time, so
  // memory is lost between calls; every copy reads the same KV namespace.
  // `env` holds the Worker's bindings (configuration, not request data), so
  // reading it here is safe for every request.
  const notes = env.NOTES;

  // A notification is a courtesy to clients: if publishing it fails, the note
  // is still saved or deleted, so log the problem instead of failing the tool
  // (a failed create_note would invite a retry that saves the note twice).
  const notesChanged = () => {
    try {
      options.onNotesChanged();
    } catch (error) {
      console.error("Couldn't publish notifications/resources/list_changed", error);
    }
  };

  registerListNotes(server, notes);
  registerGetNote(server, notes);
  registerCreateNote(server, notes, notesChanged);
  registerDeleteNote(server, notes, notesChanged);
  registerNoteResources(server, notes);
  registerSummarizeNotes(server);

  return server;
}
