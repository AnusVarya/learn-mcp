import { requireMcpAuth } from "@better-auth/mcp";
import { env } from "cloudflare:workers";
import { getAuth, mcpResourceUrl, protectedResourceMetadataUrl } from "./auth/auth";
import { resolveIdentity, toAuthInfo } from "./auth/identity";
import { handlePage } from "./auth/pages";
import { mcpHandler } from "./mcp-handler";

// /mcp behind sign-in. requireMcpAuth checks the bearer token's signature
// (against our own JWKS, read in-process), issuer, audience (this /mcp URL, so
// a token minted for another server is refused) and expiry. With no token or
// a bad one it answers 401 with a WWW-Authenticate header whose
// resource_metadata points at our protected resource metadata, which is how
// Claude and ChatGPT find where to sign in. With a good token it calls us with
// the token's claims; we add the caller's current role and pass the result to
// the MCP handler as AuthInfo.
//
// Built on first use and reused, like the auth instance it wraps.
let protectedMcp: ((request: Request) => Promise<Response>) | undefined;
function protectedMcpHandler(): (request: Request) => Promise<Response> {
  protectedMcp ??= requireMcpAuth(
    getAuth(),
    async (request, claims) => {
      const result = await resolveIdentity(env.AUTH_DB, claims, protectedResourceMetadataUrl());
      if (!result.ok) return result.response;
      return mcpHandler.fetch(request, {
        authInfo: toAuthInfo(request, claims, result.identity, mcpResourceUrl()),
      });
    },
    { resource: mcpResourceUrl() },
  );
  return protectedMcp;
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
  async fetch(request, env, ctx) {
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
  },
} satisfies ExportedHandler<Env>;
