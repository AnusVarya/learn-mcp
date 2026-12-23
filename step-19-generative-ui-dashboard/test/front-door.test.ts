import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { getAuth } from "../src/auth/auth";
import { STOCKROOM_SCOPES } from "../src/auth/scopes";
import { fetchWorker } from "./helpers";
import { everything, leaked, type Tenants, twoTenants } from "./tenancy/fixtures";

// Step 17: two people in two companies, all the way through the front door.
//
// Most tests reach the MCP handler through connect() or rpc() in helpers.ts,
// which hand it a tenant context and skip the token check, so they can be
// about roles and data. token-checks.test.ts tests the token check, but with
// a company that has no data. This file joins the two: real signed tokens,
// sent to the Worker's own fetch handler like Claude or ChatGPT would send
// them, for two companies that do have data (test/tenancy/fixtures.ts: A on
// the shared database, B on the dedicated one). It catches a break between
// the token check and the tools, such as the company being read from the
// wrong place, which neither kind of test sees on its own.

const RESOURCE = new URL("/mcp", env.PUBLIC_URL).href;
const ISSUER = new URL("/api/auth", env.PUBLIC_URL).href;
const CLIENT = "https://claude.ai/oauth/mcp-oauth-client-metadata";

/** A token as our authorization server issues one, for this person and company. */
async function tokenFor(userId: string, orgId: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const { token } = await getAuth().api.signJWT({
    body: {
      payload: {
        sub: userId,
        org_id: orgId,
        azp: CLIENT,
        iss: ISSUER,
        aud: RESOURCE,
        iat: now,
        exp: now + 300,
        scope: [...STOCKROOM_SCOPES, "offline_access"].join(" "),
      },
    },
  });
  return token;
}

type Answer = { status: number; result?: Record<string, unknown>; error?: { message: string } };

/** One 2026-07-28 JSON-RPC request to /mcp with a bearer token, through the Worker's fetch handler. */
async function call(token: string, method: string, params: Record<string, unknown> = {}): Promise<Answer> {
  const version = "2026-07-28";
  const response = await fetchWorker("http://localhost/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": version,
      "mcp-method": method,
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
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
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const text = await response.text();
  return { status: response.status, ...(text.startsWith("{") ? (JSON.parse(text) as Omit<Answer, "status">) : {}) };
}

const callTool = (token: string, name: string, args: Record<string, unknown>) => call(token, "tools/call", { name, arguments: args });

type Orders = { orders: Array<{ order_id: string; customer: string }> };
const ordersOf = (answer: Answer) => (answer.result?.structuredContent as Orders | undefined)?.orders ?? [];

let t: Tenants;
let asA: string;
let asB: string;

beforeAll(async () => {
  t = await twoTenants("front-door");
  [asA, asB] = await Promise.all([tokenFor(t.a.admin.id, t.a.orgId), tokenFor(t.b.admin.id, t.b.orgId)]);
});

describe("the front door: two people, two companies, real tokens", () => {
  it("lets each person in with their own token, and shows both the same tools", async () => {
    const [a, b] = await Promise.all([call(asA, "tools/list"), call(asB, "tools/list")]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const names = (answer: Answer) => ((answer.result?.tools ?? []) as Array<{ name: string }>).map((tool) => tool.name).sort();
    expect(names(a).length).toBeGreaterThan(0);
    expect(names(a)).toEqual(names(b));
  });

  it("shows each company its own orders", async () => {
    const a = await callTool(asA, "list_orders", { customer: t.a.only.email });
    const b = await callTool(asB, "list_orders", { customer: t.b.only.email });
    expect(ordersOf(a).map((o) => o.order_id)).toEqual([t.a.only.orderId]);
    expect(ordersOf(b).map((o) => o.order_id)).toEqual([t.b.only.orderId]);
  });

  it("shows neither company anything of the other's, even when asked for it by name", async () => {
    const aAsksForB = await callTool(asA, "list_orders", { customer: t.b.only.email });
    const bAsksForA = await callTool(asB, "list_orders", { customer: t.a.only.email });
    expect(ordersOf(aAsksForB)).toEqual([]);
    expect(ordersOf(bAsksForA)).toEqual([]);
    // The email each typed may be echoed back ("no orders for ..."); nothing else of the other company may appear.
    expect(leaked(everything(aAsksForB), t.bMarkers, [t.b.only.email])).toEqual([]);
    expect(leaked(everything(bAsksForA), t.aMarkers, [t.a.only.email])).toEqual([]);
  });

  it("keeps a write in the company that made it", async () => {
    const created = await callTool(asA, "create_order", { customer: t.a.only.email, lines: [{ product: "Saffron 1g", quantity: 2 }] });
    expect(created.result?.isError ?? false).toBe(false);
    const orderId = (created.result?.structuredContent as { order_id: string }).order_id;

    // A sees the new order beside its old one.
    expect(ordersOf(await callTool(asA, "list_orders", { customer: t.a.only.email })).map((o) => o.order_id)).toContain(orderId);
    // B, asking for that customer, still finds nothing.
    const bLooks = await callTool(asB, "list_orders", { customer: t.a.only.email });
    expect(ordersOf(bLooks)).toEqual([]);
    expect(leaked(everything(bLooks), t.aMarkers, [t.a.only.email])).toEqual([]);
  });

  it("refuses a token that names a company its person doesn't belong to", async () => {
    // Signed by us and valid in every other way: only the membership check stands in the way.
    const aIntoB = await tokenFor(t.a.admin.id, t.b.orgId);
    const answer = await call(aIntoB, "tools/list");
    expect(answer.status).toBe(403);
    const tool = await callTool(aIntoB, "list_orders", { customer: t.b.only.email });
    expect(tool.status).toBe(403);
    expect(leaked(everything(tool), t.bMarkers, [t.b.only.email, t.b.orgId])).toEqual([]);
  });
});
