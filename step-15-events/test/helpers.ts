import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exports } from "cloudflare:workers";
import { mcpHandler } from "../src/mcp-handler";
import type { Role, TenantContext, Tier } from "../src/tenant/context";
import { SHARED_DATABASE } from "../src/tenant/databases";

/**
 * A tenant context for tests, as resolveTenant would build it after checking
 * the token, the membership and the company's placement. A dedicated company
 * is in the test run's stockroom_enterprise database (HYPERDRIVE_ENTERPRISE).
 * Each call gets a fresh requestId.
 */
export function tenant(userId: string, orgId: string, role: Role, tier: Tier = "shared"): TenantContext {
  const database = tier === "dedicated" ? "HYPERDRIVE_ENTERPRISE" : SHARED_DATABASE;
  return { userId, orgId, role, tier, database, clientId: "test-client", requestId: crypto.randomUUID() };
}

/** The caller the MCP tests act as, unless a test passes another. */
export const TEST_TENANT: TenantContext = {
  ...tenant("user-test", "org-test", "member"),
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

/** Sends a request to the MCP handler as `ctx`, skipping the token check (see connect). */
const fetchMcpAs = (ctx: TenantContext) => (url: string | URL, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  headers.set("Host", new URL(url).host);
  return mcpHandler.fetch(new Request(url, { ...init, headers }), {
    authInfo: {
      token: "test-token",
      clientId: ctx.clientId,
      scopes: [],
      extra: { tenant: ctx },
    },
  });
};

export type RpcAnswer = { status: number; result?: Record<string, unknown>; error?: { code: number; message: string; data?: unknown } };

/**
 * Sends one JSON-RPC request as a 2026-07-28 client would, and returns the
 * answer as it is on the wire. For the Tasks extension (step 14): the SDK's own
 * client refuses a task as an unknown kind of result. `tasks` and `forms` say
 * whether the client declares the extension and can show a form (elicitation),
 * which it does on every request.
 */
export async function rpc(ctx: TenantContext, method: string, params: Record<string, unknown> = {}, { tasks = true, forms = true } = {}): Promise<RpcAnswer> {
  const version = "2026-07-28";
  // The header that names what the request is about: a tool, or a task.
  const name = params.name ?? params.taskId;
  const response = await fetchMcpAs(ctx)("http://localhost/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": version,
      "mcp-method": method,
      ...(typeof name === "string" ? { "mcp-name": name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": version,
          "io.modelcontextprotocol/clientInfo": { name: "stockroom-test", version: "0.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {
            ...(tasks ? { extensions: { "io.modelcontextprotocol/tasks": {} } } : {}),
            ...(forms ? { elicitation: { form: {} } } : {}),
          },
        },
      },
    }),
  });
  return { status: response.status, ...((await response.json()) as Omit<RpcAnswer, "status">) };
}

/**
 * Connects the official MCP client to /mcp as `ctx`. It calls the MCP
 * handler directly with that tenant context, skipping the token check, which
 * auth.test.ts and tenant-context.test.ts cover separately; minting real signed tokens would mean
 * running the whole OAuth flow in every test. Only test code can do this:
 * over HTTP, /mcp always goes through the token check first.
 */
export async function connect(ctx: TenantContext = TEST_TENANT): Promise<Client> {
  const fetchAs = fetchMcpAs(ctx);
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
