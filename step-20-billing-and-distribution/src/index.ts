import { handleBillingAction } from "./billing/checkout";
import { handleStripeWebhook } from "./billing/webhook";
import { requireMcpAuth } from "@better-auth/mcp";
import { env } from "cloudflare:workers";
import { getAuth, mcpResourceUrl, protectedResourceMetadataUrl, withRequestAuth } from "./auth/auth";
import { SCOPES, STOCKROOM_SCOPES } from "./auth/scopes";
import { handlePage } from "./auth/pages";
import { ORG_CLAIM } from "./auth/plugins";
import { refuseRegistration } from "./auth/registration";
import { handleEventQueue, isEventQueue } from "./events/consumer";
import { sweepOutboxes } from "./events/sweep";
import { handleQueue } from "./imports/consumer";
import { mcpHandler } from "./mcp-handler";
import { resolveTenant, toAuthInfo } from "./tenant/context";
import { tenantObjectName } from "./tenant/keys";
import { inSpan } from "./observability/spans";

// Step 11: Durable Object classes must be exported from the main module so
// Wrangler can find them (the "exports" field in wrangler.jsonc names them).
export { UserState } from "./state/user-state";
// Step 20: the per-company usage count.
export { UsageMeter } from "./usage/meter";
// Step 13: so must Workflow classes (the "workflows" field).
export { GenerateSalesReportWorkflow } from "./reports/workflow";

// /mcp behind sign-in. requireMcpAuth checks the bearer token's signature
// (against our own JWKS, read in-process), issuer, audience (this /mcp URL, so
// a token minted for another server is refused) and expiry. With no token or
// a bad one it answers 401 with a WWW-Authenticate header whose
// resource_metadata points at our protected resource metadata, which is how
// Claude and ChatGPT find where to sign in. With a good token it calls us with
// the token's claims; the tenant module (src/tenant/context.ts) re-checks the
// membership, reads the current role and builds the tenant context, which we
// pass to the MCP handler as AuthInfo.
//
// Step 16, scopes (src/auth/scopes.ts). Every /mcp request needs
// stockroom:read: a token without it gets a 403 insufficient_scope naming it.
// Each tool's own scope (write or admin) is checked by the MCP SDK when that
// tool is called, with the same kind of 403. The 401 tells clients which
// scopes to ask for: all three of ours, so one consent covers what the person
// may do (their role still limits it), plus offline_access, without which
// Claude and ChatGPT get no refresh token and must reconnect every hour.
//
// Built for each request, from that request's auth instance (auth.ts explains
// why nothing auth-related is shared between requests any more).
function protectedMcpHandler(): (request: Request) => Promise<Response> {
  return requireMcpAuth(
    getAuth(),
    async (request, claims) => {
      const result = await resolveTenant(env.AUTH_DB, claims, protectedResourceMetadataUrl());
      if (!result.ok) {
        const reason = { 401: "invalid_token", 403: "not_a_member" }[result.response.status] ?? "unavailable";
        logRefused(result.response.status, reason, { orgId: claims[ORG_CLAIM], userId: claims.sub });
        return result.response;
      }
      const { tenant } = result;
      // Step 16: every /mcp request counts against the person's own limit in
      // this company (MCP_RATE_LIMIT), reads included, so one person or a model
      // stuck in a loop can't use up the free plan's quotas for everyone.
      const { success } = await env.MCP_RATE_LIMIT.limit({ key: tenantObjectName(tenant) });
      if (!success) {
        logRefused(429, "rate_limited", tenant);
        return tooManyRequests("Too many requests from this user in the last minute. Wait a minute, then try again.");
      }
      const response = await mcpHandler.fetch(request, {
        authInfo: toAuthInfo(claims, tenant, mcpResourceUrl(), protectedResourceMetadataUrl()),
      });
      // A tool refused for a missing scope never reaches the audit log in the tools, so it's logged here.
      if (response.status === 403) logRefused(403, "insufficient_scope", tenant);
      return response;
    },
    {
      resource: mcpResourceUrl(),
      requiredScopes: [SCOPES.read],
      challengeScopes: [...STOCKROOM_SCOPES, "offline_access"],
    },
  );
}

// Which part of the Worker answers which path:
// - /api/auth/*      Better Auth: sign-in, OAuth (/api/auth/oauth2/*), JWKS.
// - /.well-known/*   Discovery documents MCP clients read after a 401: the
//                    protected resource metadata for /mcp and the
//                    authorization server metadata. Better Auth's plugins
//                    answer these too, at the paths the specs define.
// - /sign-in, /select-company, /consent   The sign-in pages (auth/pages.ts).
// - /mcp             The MCP server, behind a valid access token. CORS
//                    preflights (OPTIONS) carry no credentials and no data,
//                    so they go straight to the handler.
//
// Wrap the handlers in an object instead of exporting one directly: Wrangler
// treats a function default export as a WorkerEntrypoint class.
export default {
  fetch(request, env, ctx) {
    // Everything this request does with Better Auth uses one instance of its own.
    return withRequestAuth(() => route(request, env, ctx));
  },
  // Step 12: batches from the order-imports queue and its dead-letter queue
  // (wrangler.jsonc). src/imports/consumer.ts settles each message.
  // Step 15: and from the events queue and its own (src/events/consumer.ts).
  // Step 17: each batch in a span named for its queue, so the consumer's
  // database and queue spans nest under it.
  queue(batch) {
    return inSpan(
      "queue.consume",
      { "messaging.system": "cloudflare_queues", "messaging.destination.name": batch.queue, "messaging.batch.message_count": batch.messages.length },
      () => (isEventQueue(batch.queue) ? handleEventQueue(batch) : handleQueue(batch)),
    );
  },
  // Step 15: every hour, look for events that were saved but never published.
  // (The controller is optional only so tests can call scheduled() directly.)
  scheduled(controller?: ScheduledController) {
    return inSpan("cron.sweep_outboxes", { "cron.schedule": controller?.cron }, () => sweepOutboxes());
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
    // Step 16: sign-in, sign-up, client registration and token requests,
    // limited per IP address: nobody is signed in yet, so there's no person
    // to count. Better Auth's own limiter counts in memory, per isolate,
    // which a script spread over many requests gets around.
    if (request.method === "POST" && LIMITED_AUTH_PATHS.test(pathname)) {
      const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
      const { success } = await env.AUTH_RATE_LIMIT.limit({ key: `auth:${ip}` });
      if (!success) {
        logRefused(429, "auth_rate_limited", {});
        return tooManyRequests("Too many sign-in attempts from this network in the last minute. Wait a minute, then try again.");
      }
    }
    // Step 16: a self-registered app may only send codes back to this computer (src/auth/registration.ts).
    if (request.method === "POST" && pathname === "/api/auth/oauth2/register") {
      const refused = await refuseRegistration(request);
      if (refused) {
        logRefused(400, "registration_redirect_not_loopback", {});
        return refused;
      }
    }
    return getAuth().handler(request);
  }
  if (pathname === "/mcp") {
    if (request.method === "OPTIONS") return mcpHandler(request, env, ctx);
    const response = await protectedMcpHandler()(request);
    // No token, or one that isn't valid here: nothing about the caller is known, and the token itself is never logged.
    if (response.status === 401) logRefused(401, /error="([a-z_]+)"/.exec(response.headers.get("www-authenticate") ?? "")?.[1] ?? "no_token", {});
    return response;
  }
  // Step 20: Stripe's webhook (proved by its signature) and the billing page's two actions.
  if (pathname === "/stripe/webhook") return handleStripeWebhook(request);
  if (pathname === "/billing/checkout" || pathname === "/billing/portal") return handleBillingAction(request);
  const pageResponse = await handlePage(request);
  if (pageResponse) return pageResponse;
  return new Response("Not found", { status: 404 });
}

/** The Better Auth endpoints that create accounts, check passwords or hand out tokens. */
const LIMITED_AUTH_PATHS = /^\/api\/auth\/(sign-in|sign-up|oauth2\/(register|token)|sso\/|request-password-reset|reset-password)/;

/** A 429 with how long to wait (the limits are per minute). */
function tooManyRequests(description: string): Response {
  return new Response(JSON.stringify({ error: "rate_limited", error_description: description }), {
    status: 429,
    headers: { "content-type": "application/json", "retry-after": "60" },
  });
}

/**
 * Step 16: a request refused before it reached a tool, for the audit trail in
 * Workers Logs (tool calls themselves go to the audit_log table). Who, when
 * known, and why. Never the token, the IP address or anything the request carried.
 */
function logRefused(status: number, reason: string, who: { orgId?: unknown; userId?: unknown }): void {
  console.warn({
    event: "audit.refused",
    status,
    reason,
    orgId: typeof who.orgId === "string" ? who.orgId : null,
    userId: typeof who.userId === "string" ? who.userId : null,
  });
}
