**Live /mcp URL:** https://learn-mcp-step-04.anastoufiq.workers.dev/mcp

**Project defence:** _add the link to your recording here_

# Step 04 notes

## What this step added

The notes server now sits behind sign-in. Every user belongs to a company (a tenant) with a role, `admin` or `member`, and sees only their own notes. Better Auth is the OAuth server, inside the same Worker, and stores its data in Cloudflare D1 (`learn-mcp-step-04-auth`). Notes stay in Workers KV, in a namespace of their own for this step (`learn-mcp-step-04-notes`), so steps 2 and 3 stay live and separate while they are graded.

Signing in works in claude.ai, Claude Desktop and ChatGPT, tested on 7 December 2026 with the same Stockroom account: a note saved from Claude was listed in ChatGPT.

## How connecting works

1. The client calls `/mcp` with no token and gets `401` with `WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource/mcp"`.
2. It reads that **protected resource metadata**, which names this server as the resource and `…/api/auth` as its authorization server.
3. It reads the **authorization server metadata** at `/.well-known/oauth-authorization-server/api/auth`. That lists `client_id_metadata_document_supported: true` and `"none"` (public clients) as a token auth method, so the client chooses **CIMD**: its `client_id` is the URL of a JSON document it hosts, and our server fetches that document instead of asking the client to register.
4. The browser goes to our `/sign-in` page (sign in, or create an account), then to `/select-company` if the user belongs to more than one company, then to `/consent`, which names the app, the company and the user's role.
5. The client gets an access token: a JWT signed by our own key, with `aud` set to the `/mcp` URL and an `org_id` claim for the chosen company. It sends it as `Authorization: Bearer …` on every request.

### CIMD or DCR?

Both Claude and ChatGPT use **CIMD** with this server. Dynamic Client Registration (DCR) is switched on only as the fallback the 2026-07-28 spec still allows, for clients without CIMD, such as the MCP Inspector.

## Identity in every tool

On each `/mcp` request:

- Better Auth's `requireMcpAuth` checks the token's signature against our signing keys, its issuer, its audience (this `/mcp` URL, so a token minted for another server is refused) and its expiry.
- `src/auth/identity.ts` takes the **user** from `sub`, the **company** from `org_id` and the **app** from `azp`, all from the verified token. It reads the **role** from D1's `member` table on every request. A token without a user or company gets `401 invalid_token`; a user no longer in that company gets `403`.
- The identity travels in the MCP SDK's `authInfo` to the server factory, so every tool, resource and prompt receives it through `createServer`. **No tool takes a user or company ID as an argument**, so the model can't choose them.

## Tenant isolation

Every note's KV key is `org:<orgId>:user:<userId>:note:<noteId>`. The key is built in one place, `notesFor()` in `src/notes/store.ts`, from the verified identity, and every read, write, delete and list goes through it. Listing asks KV for the caller's prefix only, so other users' notes are never even read. A note that belongs to someone else gets the same "No note has the ID" answer as one that doesn't exist, so nothing leaks.

`list_company_members` is admin-only: it lists the people in the caller's company and returns a `Forbidden (403)` tool error for members. Because the role is read on every request, a demotion takes effect on the very next call.

`test/tenancy.test.ts` proves a second user in the same company can't read, list or delete another user's note, the same user's notes stay separate in each company, and a member can't call the admin tool. `test/auth.test.ts` covers the 401 responses and the role lookup, including removal and promotion.

## Decisions

- **Email and password sign-in, with no verification email**, because the server sends no email yet. An email address is therefore not proof of identity; companies that need that will use SSO (optional README step 9).
- **A personal company on first sign-up**, with the user as its `admin`. Users can't create more companies themselves; they join others by invitation.
- **Only two roles**, `admin` and `member`, using Better Auth's built-in permission sets. Better Auth's third role, `owner`, isn't used.
- **CIMD fetches are allowed only from `https://claude.ai` and `https://chatgpt.com`**, with GET or HEAD and no redirects (`src/auth/client-metadata-fetch.ts`). The `global_fetch_strictly_public` compatibility flag also stops the Worker reaching private addresses. Without these, a sign-in request could make the server fetch any URL (server-side request forgery).
- **Only the `authorization_code` and `refresh_token` grants.** The default also allowed `client_credentials`, which would let anyone register a client through open DCR and get a token with no user or company behind it.
- **Refresh tokens can't be reused** (`refreshTokenReuseInterval: 0`).
- **The role is never put in the token**, so removing or demoting someone doesn't wait for their token to expire.
- **No preview URLs** (`preview_urls: false`): sign-in only works on `PUBLIC_URL`, because the issuer and the `/mcp` resource are fixed to it.

## Problems we hit, and their fixes

- **Better Auth's CLI can't read D1.** `npm run auth:schema` points it at an empty in-memory SQLite database (`scripts/auth-schema.ts`) and writes the full schema to `scripts/auth-schema.sql`; `migrations/0001_better_auth.sql` is its first output. It writes outside `migrations/` so a rerun never overwrites an applied migration.
- **"Invalid URL" when generating the schema:** the OAuth provider checks its issuer, Better Auth's `baseURL`, at startup, so the schema script sets one.
- **Wrangler added a second D1 binding** when asked to add the database itself, with `"remote": true`, which would have made `wrangler dev` write to the real database. Answer **no** when Wrangler offers to edit the config.
- **"ZodLazy is not a constructor" when the Worker started:** Better Auth loads some modules with dynamic `import()`, so esbuild wrapped Zod in lazy initializers, and the MCP SDK called `z.lazy()` before Zod was ready. The tests didn't catch it because they don't use the bundle. The fix is the `alias` in `wrangler.jsonc`, which bundles Zod from its CommonJS build. The bundle is 664 KiB compressed.
- **Tests timing out at 5 seconds:** the first request in each test file waits while Better Auth loads into workerd. `vitest.config.ts` allows 30 seconds.
- **TLS error right after the first deploy:** the new Worker's certificate took a few minutes, as in step 1.

## Still to do in this step

- README step 8: a security review of token validation, redirect URIs, secret handling and CORS.
- Optional README step 9: single sign-on with `@better-auth/sso`, and a note on how Enterprise-Managed Authorization differs from SSO.

## Known limits, for later steps

- Better Auth's rate limits are kept in each Worker isolate's memory, so they aren't shared across copies of the Worker. Step 16 hardens this.
- Open DCR lets anyone register a client. Registering grants nothing by itself (every client still needs a user to sign in and consent), but it does add rows to D1.
- The `resources/list_changed` notification still can't reach other requests' listen streams in a plain Worker (see step 3's notes); that needs a Durable Object (step 11).
