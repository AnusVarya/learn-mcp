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
    // Where this Worker is reached: https://learn-mcp-step-04.<you>.workers.dev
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
    disabledPaths: ["/token"],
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
          after: async (user) => {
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
    }),
  });
  return auth;
}

export type Auth = ReturnType<typeof createAuth>;

// Built once per isolate (one running copy of the Worker) on first use, then
// reused by every request. It holds configuration and bindings only, never
// request data, so sharing it is safe, and it saves Better Auth re-checking
// the D1 schema and its OAuth resource on every request.
let instance: Auth | undefined;
export function getAuth(): Auth {
  instance ??= createAuth();
  return instance;
}
