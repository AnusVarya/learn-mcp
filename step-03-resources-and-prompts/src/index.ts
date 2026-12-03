import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once per Worker isolate (one running copy of the Worker), which then
// serves many requests from many users. So the handler holds configuration
// only, never request data: for every request it calls createServer() to build
// a fresh McpServer, answers that one request, and throws the server away.
// We pass a factory, not a server instance, so concurrent requests can never
// share a server.
//
// The handler, unlike each server, lives as long as the isolate, and it owns
// the subscriptions/listen streams that clients open to hear about changes.
// So notifications go through handler.notify, not through the short-lived
// server. The type annotation lets the factory refer to `handler` itself.
const handler: ReturnType<typeof createMcpHandler> = createMcpHandler(
  () =>
    createServer({
      onNotesChanged: () => {
        handler.notify.resourcesChanged();
      },
    }),
  { route: "/mcp" },
);

// Wrap the handler in an object instead of exporting it directly: Wrangler
// treats a function default export as a WorkerEntrypoint class.
export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
