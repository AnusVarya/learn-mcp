import { requireMcpAuth } from "@better-auth/mcp";
import { env } from "cloudflare:workers";
import { getAuth, mcpResourceUrl, protectedResourceMetadataUrl, withRequestAuth } from "./auth/auth";
import { handlePage } from "./auth/pages";
import { handleEventQueue, isEventQueue } from "./events/consumer";
import { sweepOutboxes } from "./events/sweep";
import { handleQueue } from "./imports/consumer";
import { mcpHandler } from "./mcp-handler";
import { resolveTenant, toAuthInfo } from "./tenant/context";

// Step 11: Durable Object classes must be exported from the main module so
// Wrangler can find them (the "exports" field in wrangler.jsonc names them).
export { UserState } from "./state/user-state";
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
// Built for each request, from that request's auth instance (auth.ts explains
// why nothing auth-related is shared between requests any more).
function protectedMcpHandler(): (request: Request) => Promise<Response> {
  return requireMcpAuth(
    getAuth(),
    async (request, claims) => {
      const result = await resolveTenant(env.AUTH_DB, claims, protectedResourceMetadataUrl());
      if (!result.ok) return result.response;
      return mcpHandler.fetch(request, {
        authInfo: toAuthInfo(request, claims, result.tenant, mcpResourceUrl()),
      });
    },
    { resource: mcpResourceUrl() },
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
  queue(batch) {
    return isEventQueue(batch.queue) ? handleEventQueue(batch) : handleQueue(batch);
  },
  // Step 15: every hour, look for events that were saved but never published.
  scheduled() {
    return sweepOutboxes();
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
    return getAuth().handler(request);
  }
  if (pathname === "/mcp") {
    if (request.method === "OPTIONS") return mcpHandler(request, env, ctx);
    return protectedMcpHandler()(request);
  }
  const pageResponse = await handlePage(request);
  if (pageResponse) return pageResponse;
  return new Response("Not found", { status: 404 });
}
