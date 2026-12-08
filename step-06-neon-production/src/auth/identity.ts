import type { AuthInfo } from "@modelcontextprotocol/server";
import { findMembership } from "./membership";
import { ORG_CLAIM } from "./plugins";

// Who is calling /mcp, as the tools see it. Built once per request from the
// verified access token plus a fresh membership lookup, then handed to
// createServer, so every tool, resource and prompt gets it through a closure.
// No tool takes a user or company as an argument: the model can't choose them.

export type Role = "admin" | "member";

export type Identity = {
  /** The signed-in user (the token's `sub`). */
  userId: string;
  /** The company they chose when they connected (the token's org_id claim). */
  orgId: string;
  /** Their role in that company right now, read from D1 on this request. */
  role: Role;
  /** The app they connected through, such as Claude or ChatGPT (the token's `azp`). */
  clientId: string;
};

const ROLES: ReadonlySet<string> = new Set<Role>(["admin", "member"]);

/** Where `authInfo.extra` carries the identity from the /mcp route to createServer. */
const IDENTITY_KEY = "identity";

export type IdentityResult = { ok: true; identity: Identity } | { ok: false; response: Response };

/**
 * Turns verified token claims into an Identity, or into the HTTP response that
 * explains why not. The token's signature, issuer, audience and expiry have
 * already been checked by requireMcpAuth before this runs.
 */
export async function resolveIdentity(
  db: D1Database,
  claims: Record<string, unknown>,
  resourceMetadataUrl: string,
): Promise<IdentityResult> {
  const userId = claims.sub;
  const orgId = claims[ORG_CLAIM];
  const clientId = claims.azp;
  // A token without a user and a company wasn't issued by a person signing in
  // and choosing a company, so it can't be used here. 401 + invalid_token tells
  // the client to sign in again (RFC 6750), and where to start (RFC 9728).
  if (typeof userId !== "string" || typeof orgId !== "string" || typeof clientId !== "string") {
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

  // The role is looked up on every request, never taken from the token, so
  // removing someone from a company or changing their role takes effect on
  // their very next call, not when their token expires.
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

  return { ok: true, identity: { userId, orgId, role: membership.role as Role, clientId } };
}

/** The AuthInfo the MCP SDK carries through a request, with our identity attached. */
export function toAuthInfo(
  request: Request,
  claims: Record<string, unknown>,
  identity: Identity,
  resource: string,
): AuthInfo {
  // "Bearer <token>" (or "DPoP <token>"): keep only the token itself.
  const token = request.headers.get("authorization")?.split(" ")[1] ?? "";
  return {
    token,
    clientId: identity.clientId,
    scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
    expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
    resource: new URL(resource),
    extra: { [IDENTITY_KEY]: identity },
  };
}

/**
 * Reads the identity back out of the request's AuthInfo inside the server
 * factory. Only the /mcp route (after requireMcpAuth and resolveIdentity) or a
 * test can supply it; with none, the request must not reach any tool.
 */
export function identityFromAuthInfo(authInfo: AuthInfo | undefined): Identity {
  const identity = authInfo?.extra?.[IDENTITY_KEY] as Identity | undefined;
  if (!identity) throw new Error("No verified identity for this MCP request.");
  return identity;
}
