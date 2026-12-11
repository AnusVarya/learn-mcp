import { AsyncLocalStorage } from "node:async_hooks";
import { betterAuth } from "better-auth";
import { env } from "cloudflare:workers";
import { fetchClientMetadataResource } from "./client-metadata-fetch";
import { authPlugins } from "./plugins";

/** The public URL of the /mcp endpoint: the resource every access token is issued for. */
export const mcpResourceUrl = (): string => new URL("/mcp", env.PUBLIC_URL).href;

/**
 * Where clients read this resource's metadata (RFC 9728): the well-known path
 * with the resource's path (/mcp) appended. Every 401 from /mcp points here.
 */
export const protectedResourceMetadataUrl = (): string =>
  new URL("/.well-known/oauth-protected-resource/mcp", env.PUBLIC_URL).href;

function createAuth() {
  const auth = betterAuth({
    // Where this Worker is reached: https://learn-mcp-step-09.<you>.workers.dev
    // when deployed, http://localhost:8787 in `wrangler dev` (.dev.vars).
    // Better Auth's routes live under it at /api/auth (the default basePath),
    // so the OAuth issuer is <PUBLIC_URL>/api/auth.
    baseURL: env.PUBLIC_URL,
    // Signs cookies and the OAuth flow's signed queries, and encrypts the JWT
    // signing key stored in D1. A Wrangler secret: never in code or git. Keep
    // it stable, or the stored signing key can no longer be decrypted.
    secret: env.BETTER_AUTH_SECRET,
    // D1 is passed directly: Better Auth recognises the binding and uses its
    // built-in D1 dialect, so no ORM or extra adapter is needed.
    database: env.AUTH_DB,
    // Sign-in with an email address and a password. No verification email
    // (this server sends no email yet), so an address is not proof of
    // identity; companies that need that use SSO (optional README step 9).
    emailAndPassword: { enabled: true },
    // The JWT plugin's /token route hands out session JWTs. MCP clients get
    // their tokens from /oauth2/token instead, so we switch it off.
    // A registered SSO provider can't be changed or deleted over HTTP either:
    // the plugin would let any admin of the linked company change its domain
    // or issuer, which is who gets to vouch for that company's staff. To
    // change one, the operator deletes it in D1 and registers it again.
    disabledPaths: ["/token", "/sso/update-provider", "/sso/delete-provider"],
    // A company identity provider's origin must be trusted before its SSO
    // provider can be registered (the plugin fetches its discovery document).
    // Only the issuers you've vetted, from SSO_TRUSTED_ISSUERS (comma-separated
    // https origins); empty means no SSO provider can be registered.
    trustedOrigins: ssoTrustedIssuers(),
    advanced: {
      // Behind Cloudflare, the caller's real IP is in cf-connecting-ip, which
      // Cloudflare sets itself. Better Auth uses it for rate limits and to
      // record each session's IP.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },
    databaseHooks: {
      user: {
        create: {
          // Every user belongs to a company from the start: their own personal
          // one, with them as its admin. Called with no request headers, so
          // Better Auth treats it as a server action for the new user's id.
          after: async (user, context) => {
            // Except staff created by their company's SSO: the provider adds
            // them to that company, and a personal company too would make
            // every one of them choose between two companies on every connect.
            if (context?.path?.startsWith("/sso/")) return;
            await auth.api.createOrganization({
              body: {
                name: `${user.name}'s company`,
                // Slugs must be unique; the user id makes this one unique.
                slug: `personal-${user.id.toLowerCase()}`,
                userId: user.id,
              },
            });
          },
        },
      },
    },
    plugins: authPlugins({
      resource: mcpResourceUrl(),
      fetchClientMetadataResource,
      db: env.AUTH_DB,
      ssoOperatorEmails: listVar(env.SSO_OPERATOR_EMAILS).map((email) => email.toLowerCase()),
    }),
  });
  return auth;
}

/**
 * Whether this user may register SSO providers: one of SSO_OPERATOR_EMAILS,
 * with that address verified. The plugin applies the same rule (plugins.ts);
 * the /sso-setup page uses this to decide what to show.
 */
export function isSsoOperator(user: { email: string; emailVerified: boolean }): boolean {
  return user.emailVerified && listVar(env.SSO_OPERATOR_EMAILS).some((email) => email.toLowerCase() === user.email.toLowerCase());
}

/** A comma-separated variable as a list, without blanks. */
function listVar(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/** SSO_TRUSTED_ISSUERS as origins, keeping only https ones (http://localhost too, for local testing). */
function ssoTrustedIssuers(): string[] {
  return listVar(env.SSO_TRUSTED_ISSUERS).flatMap((value) => {
    try {
      const url = new URL(value);
      const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
      return url.protocol === "https:" || (local && url.protocol === "http:") ? [url.origin] : [];
    } catch {
      return [];
    }
  });
}

export type Auth = ReturnType<typeof createAuth>;

// One Better Auth instance per request, never one shared by the isolate.
//
// Steps 4 to 6 built it once per isolate and reused it, on the reasoning that
// it held only configuration. It doesn't: its plugins keep state of their own,
// and the CIMD plugin shares in-flight metadata fetches between sign-ins for
// the same app. Deployed, ChatGPT sent two authorize requests a quarter of a
// second apart; the second waited on a fetch the first had started, the first
// ended, and Workers refused to settle that promise in another request
// ("This promise was created by a request that has since ended"). Claude sends
// one authorize request, so it never showed there, or in the tests.
//
// So each request gets its own instance: whatever a plugin keeps lives and
// dies with the request that made it (AGENTS.md: never keep data in a Worker's
// memory between requests). It costs a little set-up per request, and the
// metadata cache no longer outlives a request; correctness comes first.
//
// The instance is kept in AsyncLocalStorage for the length of the request, so
// every getAuth() inside one request (the pages, the token check, the member
// tools) shares it. index.ts opens that scope with withRequestAuth().
const requestAuth = new AsyncLocalStorage<{ auth?: Auth }>();

/** Runs `handle` with its own Better Auth instance for everything it calls. */
export function withRequestAuth<T>(handle: () => T): T {
  return requestAuth.run({}, handle);
}

/**
 * This request's Better Auth instance. Outside a request (a test calling it
 * directly, say), every call gets a fresh one, so nothing is shared there either.
 */
export function getAuth(): Auth {
  const scope = requestAuth.getStore();
  if (!scope) return createAuth();
  scope.auth ??= createAuth();
  return scope.auth;
}
