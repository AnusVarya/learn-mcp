import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";

// ⚠️ A DELIBERATELY BAD version of create_note, kept only for comparison with
// src/tools/create-note.ts (see NOTES.md). It is NOT registered in server.ts,
// so it is never deployed or shown to a model. Don't copy it.
//
// What's wrong with it, on purpose:
//   1. A vague name: "save" what? Notes, files, settings? The model has to guess.
//   2. No description, so the model can't tell when to use it, what it
//      returns, or that each call adds a new note.
//   3. A loose schema: one `data` field that accepts anything, so nothing
//      says that a note needs an account, a kind, a title and a body.
//   4. No annotations, so hosts must assume it may destroy data.
//   5. No output schema and a bare "ok", so the model gets no ID to read or
//      delete the note later.
//   6. No error handling: bad input or a KV failure throws, and the model
//      sees a raw exception message instead of what to do next.
export function registerBadSave(server: McpServer, notes: KVNamespace): void {
  server.registerTool(
    "save",
    {
      // `any` is the point of this example: it lets every call through.
      inputSchema: z.object({ data: z.any() }),
    },
    async ({ data }) => {
      await notes.put(`bad:${crypto.randomUUID()}`, JSON.stringify(data));
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
