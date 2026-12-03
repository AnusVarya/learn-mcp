import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListNotes } from "./tools/list-notes";

// The factory createMcpHandler calls on every request. Everything a request
// needs is created inside this function, so nothing about one request can
// leak into another through module scope.
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "0.1.0" });

  // The notes live in Workers KV, never in this Worker's memory. Cloudflare
  // runs many copies of the Worker and may start or stop them at any time, so
  // memory is lost between calls; every copy reads the same KV namespace.
  // `env` holds the Worker's bindings (configuration, not request data), so
  // reading it here is safe for every request.
  const notes = env.NOTES;

  registerListNotes(server, notes);
  registerGetNote(server, notes);
  registerCreateNote(server, notes);
  registerDeleteNote(server, notes);

  return server;
}
