import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exports } from "cloudflare:workers";
import { STOCKROOM_SCOPES } from "../src/auth/scopes";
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

/**
 * Sends a request to the MCP handler as `ctx`, skipping the token check (see
 * connect). The token's scopes are all of ours unless a test passes fewer
 * (test/tool-scopes.test.ts), so other tests are about roles and data.
 */
const fetchMcpAs = (ctx: TenantContext, scopes: readonly string[] = STOCKROOM_SCOPES) => (url: string | URL, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  headers.set("Host", new URL(url).host);
  return mcpHandler.fetch(new Request(url, { ...init, headers }), {
    authInfo: {
      token: "",
      clientId: ctx.clientId,
      scopes: [...scopes],
      extra: { tenant: ctx },
    },
  });
};

export type RpcAnswer = {
  status: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
  /** The WWW-Authenticate header, on a 401 or 403. */
  challenge?: string;
};

/**
 * Sends one JSON-RPC request as a 2026-07-28 client would, and returns the
 * answer as it is on the wire. For the Tasks extension (step 14): the SDK's own
 * client refuses a task as an unknown kind of result. `tasks` and `forms` say
 * whether the client declares the extension and can show a form (elicitation),
 * which it does on every request.
 */
export async function rpc(
  ctx: TenantContext,
  method: string,
  params: Record<string, unknown> = {},
  { tasks = true, forms = true, urls = false, scopes = STOCKROOM_SCOPES }: { tasks?: boolean; forms?: boolean; urls?: boolean; scopes?: readonly string[] } = {},
): Promise<RpcAnswer> {
  const version = "2026-07-28";
  // The header that names what the request is about: a tool, or a task.
  const name = params.name ?? params.taskId;
  const response = await fetchMcpAs(ctx, scopes)("http://localhost/mcp", {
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
            ...(forms || urls ? { elicitation: { ...(forms ? { form: {} } : {}), ...(urls ? { url: {} } : {}) } } : {}),
          },
        },
      },
    }),
  });
  // A refused scope is an HTTP 403 with an OAuth error body, not JSON-RPC.
  const body = (await response.json()) as Omit<RpcAnswer, "status"> & { error?: unknown };
  return { status: response.status, ...body, challenge: response.headers.get("www-authenticate") ?? undefined } as RpcAnswer;
}

/**
 * Connects the official MCP client to /mcp as `ctx`. It calls the MCP
 * handler directly with that tenant context, skipping the token check, which
 * auth.test.ts and tenant-context.test.ts cover separately; minting real signed tokens would mean
 * running the whole OAuth flow in every test. Only test code can do this:
 * over HTTP, /mcp always goes through the token check first.
 */
export async function connect(ctx: TenantContext = TEST_TENANT, { confirm = true }: { confirm?: boolean } = {}): Promise<Client> {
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
  if (confirm) confirmAsThePerson(client);
  return client;
}

/**
 * Step 16: destructive tools ask the person to confirm (src/confirm/confirm.ts).
 * This client declares no forms, so it gets the two-call fallback: the first
 * call returns a sealed confirmation and the word to type. For tests that are
 * about something else, connect() answers it as a person who read the summary
 * and typed the word correctly, then returns the second call's result.
 * test/confirmations.test.ts tests the confirmation itself, with confirm: false
 * and with rpc().
 */
function confirmAsThePerson(client: Client): void {
  const callTool = client.callTool.bind(client);
  client.callTool = (async (params: Parameters<Client["callTool"]>[0], ...rest: unknown[]) => {
    const call = callTool as (p: typeof params, ...r: unknown[]) => ReturnType<Client["callTool"]>;
    const first = await call(params, ...rest);
    const asked = first.structuredContent as { confirmation_required?: boolean; confirmation?: string; type_to_confirm?: string } | undefined;
    if (first.isError !== true || asked?.confirmation_required !== true) return first;
    return call({ ...params, arguments: { ...params.arguments, confirmation: asked.confirmation, typed_confirmation: asked.type_to_confirm } }, ...rest);
  }) as Client["callTool"];
}
