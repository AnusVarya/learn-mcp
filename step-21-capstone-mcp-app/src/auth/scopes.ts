import { type McpServer, requireScopes, type ScopeChallengeHandler } from "@modelcontextprotocol/server";

// What an access token may be used for (book lesson 18.7, and "Scope
// minimization" in the MCP security best practices). Two guards, each enough
// to refuse a call on its own:
//
//   1. The scope, in the token. Says what the person allowed this app (Claude,
//      ChatGPT) to do with their account when they connected. Checked by the
//      MCP SDK before a tool runs: requireScopes below, wired to every tool by
//      enforceToolScopes.
//   2. The role, in the database. Says what the person may do in this company
//      right now. Checked by each tool against the role resolveTenant read from
//      D1 on this request (hasRole in src/tenant/context.ts).
//
// A call goes ahead only when both allow it. An admin who connected an app
// with read-only scopes can't remove anyone through it, and a member whose
// token carries stockroom:admin still can't, because their role says no.
//
// This file must not import `cloudflare:workers` or read `env`: plugins.ts
// imports it, and the Better Auth CLI loads plugins.ts in Node.js.

/** The three scopes this server defines. Every /mcp request needs `read`. */
export const SCOPES = {
  /** Read the company's data and use the widgets. */
  read: "stockroom:read",
  /** Record stock and create purchase orders. */
  write: "stockroom:write",
  /** Manage the company: team, settings, and later catalog and approvals. Managers only. */
  admin: "stockroom:admin",
} as const;

export type Scope = (typeof SCOPES)[keyof typeof SCOPES];

/** Our scopes, in the order the consent page lists them. */
export const STOCKROOM_SCOPES: readonly Scope[] = [SCOPES.read, SCOPES.write, SCOPES.admin];

/**
 * The OpenID Connect scopes Better Auth offers by default. Kept, because MCP
 * clients ask for them, and offline_access is what gets a refresh token, so
 * the person stays connected after an access token expires.
 */
export const OIDC_SCOPES = ["openid", "profile", "email", "offline_access"] as const;

/** Plain words for each scope, for the consent page. */
export const SCOPE_DESCRIPTIONS: Record<Scope, string> = {
  [SCOPES.read]: "Read your company's products, stock, suppliers and purchase orders",
  [SCOPES.write]: "Record stock and create purchase orders",
  [SCOPES.admin]: "Manage your company (team and settings), if you're a manager",
};

/**
 * The one scope each tool needs, besides `read` (which the /mcp gate in
 * index.ts requires for every request). Every tool the server lists must be
 * here: enforceToolScopes refuses to register one that isn't, so a new tool
 * can't ship without a scope. test/tool-scopes.test.ts checks both directions.
 */
export const TOOL_SCOPES: Readonly<Record<string, Scope>> = {
  get_company_settings: SCOPES.read,
  list_company_members: SCOPES.read,
  list_my_companies: SCOPES.read,
  invite_member: SCOPES.admin,
  remove_member: SCOPES.admin,
  update_company_settings: SCOPES.admin,
  find_products: SCOPES.read,
  get_product: SCOPES.read,
  get_stock_levels: SCOPES.read,
  record_stock_movement: SCOPES.write,
  record_stock_count: SCOPES.write,
  create_product: SCOPES.admin,
  update_product: SCOPES.admin,
  list_suppliers: SCOPES.read,
  create_supplier: SCOPES.admin,
  update_supplier: SCOPES.admin,
  set_supplier_price: SCOPES.admin,
  list_purchase_orders: SCOPES.read,
  get_purchase_order: SCOPES.read,
  create_purchase_order: SCOPES.write,
  receive_purchase_order: SCOPES.write,
  approve_purchase_order: SCOPES.admin,
  mark_purchase_order_sent: SCOPES.admin,
  cancel_purchase_order: SCOPES.admin,
  open_reorder_form: SCOPES.read,
  show_inventory_dashboard: SCOPES.read,
  get_my_plan: SCOPES.read,
  upgrade_plan: SCOPES.admin,
};

/** The scope a tool needs, or an error if the tool has none: no tool is left open by mistake. */
export function scopeForTool(name: string): Scope {
  const scope = TOOL_SCOPES[name];
  if (!scope) throw new Error(`Tool "${name}" has no scope in TOOL_SCOPES (src/auth/scopes.ts). Add one before registering it.`);
  return scope;
}

/**
 * Makes every tool registered on `server` from now on require its scope from
 * TOOL_SCOPES, through the SDK's requireScopes. Call it right after creating
 * the server, before any tool is registered (createServer does).
 *
 * It wraps server.registerTool rather than editing every registration, so the
 * rule lives in one place and also covers registerAppTool (MCP Apps), which
 * calls server.registerTool itself. The wrapper adds `scopeChallenge` to the
 * tool's config and changes nothing else.
 */
export function enforceToolScopes(server: McpServer): void {
  // registerTool has several overloads; the wrapper passes every argument
  // through untouched, so it only needs to know the first two.
  const register = server.registerTool.bind(server) as (name: string, config: object, ...rest: unknown[]) => unknown;
  const scoped = (name: string, config: object, ...rest: unknown[]) =>
    register(name, { ...config, scopeChallenge: toolScopeChallenge(name) }, ...rest);
  server.registerTool = scoped as McpServer["registerTool"];
}

/**
 * The SDK's requireScopes for this tool's scope, with an error description
 * that names the tool and the scope, so the person (and the client's logs)
 * can see why the call was refused. requireScopes decides; this only words it.
 */
function toolScopeChallenge(name: string): ScopeChallengeHandler {
  const scope = scopeForTool(name);
  const check = requireScopes(scope);
  return async (context) => {
    const challenge = await check(context);
    if (!challenge) return undefined;
    // RFC 6750 allows only printable ASCII here, without quotes or backslashes.
    return {
      ...challenge,
      errorDescription: `The tool ${name} needs the ${scope} scope, which this connection was not given. Reconnect and allow it.`,
    };
  };
}
