import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once per Worker isolate (one running copy of the Worker), which then
// serves many requests from many users. So the handler holds configuration
// only, never request data: for every request it calls createServer() to build
// a fresh McpServer, answers that one request, and throws the server away.
// We pass the factory itself, not a server instance, so concurrent requests
// can never share a server.
const handler = createMcpHandler(createServer, { route: "/mcp" });

// Wrap the handler in an object instead of exporting it directly: Wrangler
// treats a function default export as a WorkerEntrypoint class.
export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
