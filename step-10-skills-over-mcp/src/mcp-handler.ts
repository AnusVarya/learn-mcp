import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";
import { tenantFromAuthInfo } from "./tenant/context";

// Created once per Worker isolate (one running copy of the Worker), which then
// serves many requests from many users. So the handler holds configuration
// only, never request data: for every request it calls the factory below to
// build a fresh McpServer, answers that one request, and throws the server
// away. We pass a factory, not a server instance, so concurrent requests can
// never share a server, or each other's tenant context.
//
// The factory receives the request's AuthInfo, which index.ts fills in only
// after the token is verified and the membership re-checked. That's how the
// tenant context reaches createServer, and from there every tool.
//
// This lives in its own module, not index.ts, so the tests can call it with a
// test tenant context without needing a real signed token.
export const mcpHandler = createMcpHandler(
  (ctx) => createServer({ tenant: tenantFromAuthInfo(ctx.authInfo) }),
  { route: "/mcp" },
);
