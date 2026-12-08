import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exports } from "cloudflare:workers";
import type { Identity } from "../src/auth/identity";
import { mcpHandler } from "../src/mcp-handler";

/** The caller the MCP tests act as, unless a test passes another. */
export const TEST_IDENTITY: Identity = {
  userId: "user-test",
  orgId: "org-test",
  role: "member",
  clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata",
};

/**
 * Sends a request straight into this Worker's fetch handler, inside the same
 * workerd runtime: no `wrangler dev` and no network. A request that never
 * crosses the network has no Host header, and createMcpHandler checks Host
 * against its allowed hostnames, so we set it the way a real client would.
 * Use it to test what the outside world sees, such as the 401 on /mcp.
 */
export const fetchWorker = (url: string | URL, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  headers.set("Host", new URL(url).host);
  return exports.default.fetch(new Request(url, { ...init, headers }));
};

/**
 * Connects the official MCP client to /mcp as `identity`. It calls the MCP
 * handler directly with that identity, skipping the token check, which
 * auth.test.ts covers separately; minting real signed tokens would mean
 * running the whole OAuth flow in every test. Only test code can do this:
 * over HTTP, /mcp always goes through the token check first.
 */
export async function connect(identity: Identity = TEST_IDENTITY): Promise<Client> {
  const fetchAs = (url: string | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("Host", new URL(url).host);
    return mcpHandler.fetch(new Request(url, { ...init, headers }), {
      authInfo: {
        token: "test-token",
        clientId: identity.clientId,
        scopes: [],
        extra: { identity },
      },
    });
  };
  // localhost is one of the hostnames createMcpHandler accepts by default.
  // The SDK's client speaks the 2025 protocol unless told otherwise. Pin it to
  // 2026-07-28, the revision this bootcamp targets, so the tests exercise the
  // stateless protocol (and subscriptions/listen) rather than the legacy one.
  const client = new Client(
    { name: "stockroom-test", version: "0.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), { fetch: fetchAs }));
  return client;
}
