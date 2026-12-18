import type { AuthInfo } from "@modelcontextprotocol/server";
import { findMembership } from "../auth/membership";
import { ORG_CLAIM } from "../auth/plugins";
import { logSafely } from "../db/safe-error";
import type { DatabaseBinding } from "./databases";
import { lookupPlacement } from "./router";

// The tenant context: who is calling /mcp and for which company, resolved once
// per request and handed to every tool, resource and prompt (book lessons
// 18.10 and 18.12). It's the only place the server learns the company.
//
// Two rules hold it together:
//   1. The company comes only from the verified access token (the org_id
//      claim). The user picks it on the consent page when they connect, and
//      the token speaks for that company for its whole life. No tool, resource
//      or prompt takes a company or user ID as input, and there's no tool that
//      switches company: to work in another company, the user connects again.
//   2. Membership and role are read from the membership table (D1) on every
//      request, never trusted from the token. So a removed member is refused
//      and a demoted admin loses admin tools on their very next call, not when
//      their token runs out.
//
// Membership decides which company's data a call may touch; the role decides
// what the call may do there (hasRole below).

export type Role = "admin" | "member";

/**
 * How the company's business data is kept apart (TENANCY.md): `shared` tables
 * with row-level security, or a `dedicated` Neon database for an enterprise
 * company. Tools never read it: forTenant uses `database`, which comes with it.
 */
export type Tier = "shared" | "dedicated";

export type TenantContext = {
  /** The company the user chose when they connected (the token's org_id claim). */
  orgId: string;
  /** The signed-in user (the token's `sub`). */
  userId: string;
  /** Their role in that company right now, read from D1 on this request. */
  role: Role;
  /** Where this company's business data lives (from the tenants catalog). */
  tier: Tier;
  /** The Hyperdrive binding of that database, for forTenant. Tools never read it. */
  database: DatabaseBinding;
  /** The app they connected through, such as Claude or ChatGPT (the token's `azp`). */
  clientId: string;
  /** A fresh ID for this one request, for logs and the tenant envelope. */
  requestId: string;
};

const ROLES: ReadonlySet<string> = new Set<Role>(["admin", "member"]);

/** Higher can do everything lower can. */
const ROLE_RANK: Record<Role, number> = { member: 1, admin: 2 };

/** Whether the caller's current role allows something that needs `required`. */
export function hasRole(ctx: Pick<TenantContext, "role">, required: Role): boolean {
  return ROLE_RANK[ctx.role] >= ROLE_RANK[required];
}

/** Where `authInfo.extra` carries the context from the /mcp route to createServer. */
const TENANT_KEY = "tenant";

export type TenantResult = { ok: true; tenant: TenantContext } | { ok: false; response: Response };

/**
 * Turns verified token claims into the request's tenant context, or into the
 * HTTP response that explains why not. The token's signature, issuer,
 * audience and expiry have already been checked by requireMcpAuth.
 */
export async function resolveTenant(
  db: D1Database,
  claims: Record<string, unknown>,
  resourceMetadataUrl: string,
): Promise<TenantResult> {
  const userId = claims.sub;
  const orgId = claims[ORG_CLAIM];
  const clientId = claims.azp;
  // A token without a user and a company wasn't issued by a person signing in
  // and choosing a company, so it can't be used here. 401 + invalid_token tells
  // the client to sign in again (RFC 6750), and where to start (RFC 9728).
  if (
    typeof userId !== "string" ||
    userId.length === 0 ||
    typeof orgId !== "string" ||
    orgId.length === 0 ||
    typeof clientId !== "string"
  ) {
    return {
      ok: false,
      response: new Response(
        JSON.stringify({
          error: "invalid_token",
          error_description: "This token doesn't name a signed-in user and company. Connect again.",
        }),
        {
          status: 401,
          headers: {
            "content-type": "application/json",
            "www-authenticate": `Bearer error="invalid_token", error_description="Token has no user or company", resource_metadata="${resourceMetadataUrl}"`,
          },
        },
      ),
    };
  }

  // Membership and role, read now, on this request.
  const membership = await findMembership(db, userId, orgId);
  if (!membership || !ROLES.has(membership.role)) {
    return {
      ok: false,
      response: new Response(
        JSON.stringify({
          error: "forbidden",
          error_description:
            "You're no longer a member of the company this connection is for. Ask an admin of that company, or connect again and choose another company.",
        }),
        { status: 403, headers: { "content-type": "application/json" } },
      ),
    };
  }

  // Which database the company's data lives in (src/tenant/router.ts). Only
  // after the membership check, so a non-member learns nothing about it.
  let placement: Awaited<ReturnType<typeof lookupPlacement>>;
  try {
    placement = await lookupPlacement(orgId);
  } catch (error) {
    logSafely("Couldn't find the company's database", error);
    return {
      ok: false,
      response: new Response(
        JSON.stringify({
          error: "temporarily_unavailable",
          error_description: "The company's data couldn't be reached just now. Try again in a moment.",
        }),
        { status: 503, headers: { "content-type": "application/json", "retry-after": "5" } },
      ),
    };
  }

  return {
    ok: true,
    tenant: {
      orgId,
      userId,
      role: membership.role as Role,
      tier: placement.tier,
      database: placement.database,
      clientId,
      requestId: crypto.randomUUID(),
    },
  };
}

/** The AuthInfo the MCP SDK carries through a request, with the tenant context attached. */
export function toAuthInfo(
  claims: Record<string, unknown>,
  tenant: TenantContext,
  resource: string,
  resourceMetadataUrl: string,
): AuthInfo {
  return {
    // Step 16: the raw access token stays out of the request from here on.
    // It was issued for this server only (its audience), so it must never be
    // passed on to another service (token passthrough, which the MCP spec
    // forbids). Nothing here needs it after requireMcpAuth has checked it, so
    // no tool, queue message or webhook can send it anywhere. The SDK's type
    // requires a string; it never reads it.
    token: "",
    clientId: tenant.clientId,
    // What the person allowed this app to do (src/auth/scopes.ts). The SDK
    // checks each tool's scope against this list before the tool runs.
    scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
    expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
    resource: new URL(resource),
    // Where a 403 insufficient_scope tells the client to look (RFC 9728).
    resourceMetadataUrl,
    extra: { [TENANT_KEY]: tenant },
  };
}

/**
 * Reads the tenant context back out of the request's AuthInfo inside the
 * server factory. Only the /mcp route (after requireMcpAuth and resolveTenant)
 * or a test can supply it; with none, the request must not reach any tool.
 */
export function tenantFromAuthInfo(authInfo: AuthInfo | undefined): TenantContext {
  const tenant = authInfo?.extra?.[TENANT_KEY] as TenantContext | undefined;
  if (!tenant) throw new Error("No verified tenant context for this MCP request.");
  return tenant;
}
