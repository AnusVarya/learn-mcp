import { McpServer } from "@modelcontextprotocol/server";
import { registerGetTime } from "./tools/get-time";
import { registerGreet } from "./tools/greet";

// The factory createMcpHandler calls on every request. Everything a request
// needs is created inside this function, so nothing about one request can
// leak into another through module scope.
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "0.1.0" });

  registerGreet(server);
  registerGetTime(server);

  return server;
}
