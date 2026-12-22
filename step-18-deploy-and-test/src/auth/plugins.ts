import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { APIError } from "better-auth/api";
import { sso } from "@better-auth/sso";
import { jwt, organization } from "better-auth/plugins";
import { adminAc, memberAc } from "better-auth/plugins/organization/access";
import { isAllowedClientMetadataUrl } from "./client-metadata-fetch";
import { chosenMembership, listMemberships } from "./membership";
import { OIDC_SCOPES, STOCKROOM_SCOPES } from "./scopes";

// The Better Auth plugins this server uses, in one place. The Worker's auth
// instance (auth.ts) and the schema script (scripts/auth-schema.ts) both build
// their plugin list here, so the tables we create in D1 always match the
// plugins the Worker runs. Plugins decide the schema: after adding or removing
// one here, run `npm run auth:schema`, compare scripts/auth-schema.sql (the
// full schema) with the migrations already in migrations/, and put only the
// new statements in the next numbered migration. Never edit a migration that
// has been applied.
//
// This file must not import `cloudflare:workers` or read `env`, because the
// Better Auth CLI loads it in Node.js to generate the schema.

/** The claim in our access tokens that names the company the user connected as. */
export const ORG_CLAIM = "org_id";

export type AuthPluginConfig = {
  /** This server's /mcp URL: the resource tokens are issued for (their `aud`). */
  resource: string;
  /** How the CIMD plugin fetches a client's metadata document (client-metadata-fetch.ts). */
  fetchClientMetadataResource: ClientMetadataResourceFetch;
  /**
   * The auth database, for the sign-in callbacks below. The schema script
   * passes none: generating the schema never runs these callbacks.
   */
  db: D1Database | undefined;
  /**
   * Who may register a company's SSO provider: the operator's email
   * addresses (SSO_OPERATOR_EMAILS), and only once that address is verified.
   * Everyone else gets a limit of 0.
   */
  ssoOperatorEmails: readonly string[];
};

export function authPlugins(config: AuthPluginConfig) {
  const db = (): D1Database => {
    if (!config.db) throw new Error("The auth database isn't available here.");
    return config.db;
  };

  return [
    // Signs access tokens as JWTs and publishes the public keys (/api/auth/jwks)
    // that the /mcp route uses to check them, so checking a token needs no
    // database lookup. disableSettingJwtHeader stops the plugin adding a
    // session JWT header to every response, which we don't use.
    jwt({ disableSettingJwtHeader: true }),

    // Makes Better Auth the OAuth server MCP clients sign in through: it serves
    // /api/auth/oauth2/authorize and /api/auth/oauth2/token, the authorization
    // server metadata, and this resource's protected resource metadata.
    mcp({
      // The canonical /mcp URL. Every access token is issued for it (its `aud`
      // claim), and the protected resource metadata names it, so a token
      // minted for another server is rejected here (RFC 8707).
      resource: config.resource,
      // Our own pages (pages.ts). The authorize endpoint sends the browser to
      // them with a signed query that the pages pass back to continue the flow.
      loginPage: "/sign-in",
      consentPage: "/consent",

      // Only people sign in here: the authorization code flow, plus refresh
      // tokens to stay connected. The default also allows client_credentials,
      // where an app gets a token for itself with no user or company behind
      // it; with open DCR, anyone could do that, so it's switched off.
      grantTypes: ["authorization_code", "refresh_token"],
      // Step 16: the scopes an app may ask for (src/auth/scopes.ts). The
      // protected resource metadata lists ours as scopes_supported (Better
      // Auth leaves the OpenID ones out of it), and the consent page shows each
      // in plain words. A token carries only what was asked for and allowed.
      scopes: [...OIDC_SCOPES, ...STOCKROOM_SCOPES],
      // An access token lasts an hour (Better Auth's default, written down so
      // it's a decision, not an accident). A stolen one is useful for at most
      // that long; staying connected uses the rotating refresh token.
      accessTokenExpiresIn: 3600,

      // A rotated refresh token is never accepted again. The MCP default (30
      // seconds) lets a retry reuse it, which also lets a stolen one be replayed.
      refreshTokenReuseInterval: 0,

      // Dynamic Client Registration (RFC 7591), kept only as the fallback the
      // 2026-07-28 spec still allows for clients without CIMD (such as the MCP
      // Inspector). Both flags are needed: the first opens /oauth2/register, the
      // second lets a client register without a signed-in user, which is how
      // MCP clients do it. Registering grants nothing: every client must still
      // send the user through sign-in and consent.
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      // A registration that omits application_type counts as a native app when
      // its redirect URI is on localhost (the MCP Inspector), otherwise web.
      clientRegistrationDefaultApplicationType: "infer",

      // After sign-in and before consent: which company is this connection for?
      postLogin: {
        page: "/select-company",
        // Ask only when the user belongs to more than one company and hasn't
        // picked one in this flow. `isContinuation` alone proves nothing (the
        // browser chooses to send it), so we also check the session's choice.
        shouldRedirect: async ({ user, session, isContinuation }) => {
          const memberships = await listMemberships(db(), user.id);
          if (memberships.length <= 1) return false;
          if (!isContinuation) return true;
          return !memberships.some((m) => m.organizationId === session.activeOrganizationId);
        },
        // The chosen company is saved with the user's consent and their tokens
        // (the `referenceId` columns), so each company gets its own consent.
        consentReferenceId: async ({ user, session }) => {
          const membership = await chosenMembership(db(), user.id, session.activeOrganizationId);
          if (!membership) {
            throw new APIError("BAD_REQUEST", {
              message: "Choose which company to connect before continuing.",
            });
          }
          return membership.organizationId;
        },
      },
      // Puts the chosen company in every access token, where the /mcp route
      // reads it. The role is NOT put in the token: it's looked up on every
      // request, so removing or demoting someone takes effect immediately.
      customAccessTokenClaims: ({ referenceId }) => (referenceId ? { [ORG_CLAIM]: referenceId } : {}),
    }),

    // Client ID Metadata Documents: Claude and ChatGPT identify themselves by
    // the URL of a JSON document they host instead of registering first. With
    // this plugin the metadata advertises client_id_metadata_document_supported
    // and the "none" (public client) token auth method, which is what Claude
    // and ChatGPT look for before choosing CIMD.
    cimd({
      fetchClientMetadataResource: config.fetchClientMetadataResource,
      // The MCP 2026-07-28 profile: also requires client_name and redirect_uris.
      metadataProfile: "mcp-2026-07-28",
      // Turn down any other metadata URL before fetching anything.
      isMetadataDocumentUrlAllowed: (clientIdUrl) => isAllowedClientMetadataUrl(clientIdUrl),
    }),

    // Companies (tenants), their members and roles, and invitations.
    organization({
      // Only two roles: `admin` (manages members and invitations) and `member`
      // (no management rights). These are Better Auth's built-in permission
      // sets for those names; we leave out its third role, `owner`. (The `ac`
      // option is only for custom permission statements, which we don't have.)
      roles: { admin: adminAc, member: memberAc },
      // Whoever creates a company becomes its admin.
      creatorRole: "admin",
      // Users can't create more companies themselves. Each gets a personal one
      // when they sign up (auth.ts), and joins others by invitation.
      allowUserToCreateOrganization: false,
      // An invitation is accepted only by a signed-in user whose email matches
      // it AND is verified. This server signs people in with a password and
      // sends no verification email, so without this anyone could sign up
      // with someone else's address and take their invitation. TENANCY.md
      // explains what it means for who can accept today.
      requireEmailVerificationOnInvitation: true,
    }),

    // Single sign-on with a company's own identity provider (step 7, README
    // instruction 6; TENANCY.md section 8). OIDC here; the plugin also does SAML.
    //
    // A provider is linked to one company (its organizationId, given when it's
    // registered). Staff who sign in through it are added to that company as
    // members the first time, which replaces invitations for that company.
    // Everything else stays as it was: the company still comes from the token
    // chosen at connect time, and the role from the membership table on every
    // request. SSO proves who someone is; this server decides what they may do.
    sso({
      organizationProvisioning: {
        // New staff join as members. An admin promotes anyone who needs more.
        defaultRole: "member",
      },
      // Who may register a provider. By default any signed-in user may register
      // 10, and every user here is the admin of their own personal company, so
      // anyone could link a provider that claims a client's email domain and
      // send that client's staff to an identity provider they control. So only
      // the operator may, and only from a verified address: password accounts
      // are never verified here, so a stranger can't sign up as the operator.
      providersLimit: (user) =>
        user.emailVerified && config.ssoOperatorEmails.includes(user.email.toLowerCase()) ? 10 : 0,
      // Left at its default (false) on purpose: trusting the identity
      // provider's email_verified claim would let whoever registers a provider
      // vouch for any address. So SSO users' emails stay unverified, and the
      // invitation rule (TENANCY.md section 7) is unchanged.
      trustEmailVerified: false,
    }),
  ];
}
