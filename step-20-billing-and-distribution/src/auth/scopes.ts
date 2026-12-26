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
  /** Read the company's data, and use the widgets, skills, tasks and events. */
  read: "stockroom:read",
  /** Make orders and reports, and change your own draft. */
  write: "stockroom:write",
  /** Manage the company: members, settings, playbook, policies, imports, approvals. Admins only. */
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
  [SCOPES.read]: "Read your company's orders, sales, policies, reports and events",
  [SCOPES.write]: "Place orders, change your draft order and start sales reports",
  [SCOPES.admin]: "Manage your company (members, settings, playbook, policies, imports, report approval), if you're an admin",
};

/**
 * The one scope each tool needs, besides `read` (which the /mcp gate in
 * index.ts requires for every request). Every tool the server lists must be
 * here: enforceToolScopes refuses to register one that isn't, so a new tool
 * can't ship without a scope. test/tool-scopes.test.ts checks both directions.
 *
 * The admin tools need `admin`, not `write` as well: they're the company's
 * management tools, and an admin app can be given them without order rights.
 */
export const TOOL_SCOPES: Readonly<Record<string, Scope>> = {
  // Reading.
  answer_business_question: SCOPES.read,
  compare_designs: SCOPES.read,
  describe_schema: SCOPES.read,
  find_products: SCOPES.read,
  get_company_settings: SCOPES.read,
  get_import_status: SCOPES.read,
  get_my_plan: SCOPES.read,
  get_report_status: SCOPES.read,
  get_sales_summary: SCOPES.read,
  list_company_members: SCOPES.read,
  list_my_companies: SCOPES.read,
  list_orders: SCOPES.read,
  list_recent_events: SCOPES.read,
  show_dashboard: SCOPES.read,
  open_order_form: SCOPES.read, // only shows the form; the form calls create_order
  search_sales_policy: SCOPES.read,
  view_draft: SCOPES.read,
  // Everyday changes any member may make.
  add_to_draft: SCOPES.write,
  clear_draft: SCOPES.write,
  submit_draft: SCOPES.write,
  create_order: SCOPES.write,
  start_sales_report: SCOPES.write,
  generate_sales_report: SCOPES.write,
  confirm_sales_report: SCOPES.write,
  // Managing the company. Each of these also checks for the admin role.
  add_policy_document: SCOPES.admin,
  approve_report: SCOPES.admin,
  bulk_import_orders: SCOPES.admin,
  invite_member: SCOPES.admin,
  remove_member: SCOPES.admin,
  update_company_playbook: SCOPES.admin,
  update_company_settings: SCOPES.admin,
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
 * It wraps server.registerTool rather than editing 29 registrations, so the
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
