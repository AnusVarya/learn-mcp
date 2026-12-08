import { createMcpHandler } from "agents/mcp/server";
import { identityFromAuthInfo } from "./auth/identity";
import { createServer } from "./server";

// Created once per Worker isolate (one running copy of the Worker), which then
// serves many requests from many users. So the handler holds configuration
// only, never request data: for every request it calls the factory below to
// build a fresh McpServer, answers that one request, and throws the server
// away. We pass a factory, not a server instance, so concurrent requests can
// never share a server, or each other's identity.
//
// The factory receives the request's AuthInfo, which index.ts fills in only
// after the token is verified and the role looked up. That's how the caller's
// identity reaches createServer, and from there every tool.
//
// This lives in its own module, not index.ts, so the tests can call it with a
// test identity without needing a real signed token.
export const mcpHandler = createMcpHandler(
  (ctx) => createServer({ identity: identityFromAuthInfo(ctx.authInfo) }),
  { route: "/mcp" },
);
