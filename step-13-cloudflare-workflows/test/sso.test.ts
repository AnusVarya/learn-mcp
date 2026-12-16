import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAuth } from "../src/auth/auth";
import { fetchWorker } from "./helpers";

// Single sign-on (src/auth/plugins.ts, TENANCY.md section 8).
//
// What these tests can check without a real identity provider: that the
// plugin loads in the Workers runtime at all (every test here needs it), who
// may register a provider, that a provider is linked to a company, that a
// registered provider can't be changed over HTTP, and the pages. Signing in
// through a real identity provider, and being added to its company as a
// member, is checked by hand (TENANCY.md section 8).
//
// vitest.config.ts sets SSO_OPERATOR_EMAILS to operator@stockroom.test and
// trusts https://idp.example.test.

const PASSWORD = "a long test password";
const origin = new URL(env.PUBLIC_URL).origin;

/** Signs up (or in) through Better Auth and returns the browser's cookie header. */
async function session(email: string, verified = false): Promise<{ cookie: string; userId: string }> {
  const existing = await env.AUTH_DB.prepare(`select "id" from "user" where "email" = ?`).bind(email).first<{ id: string }>();
  if (!existing) await getAuth().api.signUpEmail({ body: { name: email.split("@")[0]!, email, password: PASSWORD } });
  if (verified) await env.AUTH_DB.prepare(`update "user" set "emailVerified" = 1 where "email" = ?`).bind(email).run();
  const response = await getAuth().api.signInEmail({ body: { email, password: PASSWORD }, asResponse: true });
  const cookie = response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const user = await env.AUTH_DB.prepare(`select "id" from "user" where "email" = ?`).bind(email).first<{ id: string }>();
  return { cookie, userId: user!.id };
}

/** The user's own (personal) company, which they're the admin of. */
const personalCompany = async (userId: string) =>
  (await env.AUTH_DB.prepare(`select "organizationId" from "member" where "userId" = ? and "role" = 'admin'`).bind(userId).first<{ organizationId: string }>())!
    .organizationId;

/** A provider registration that doesn't fetch a discovery document. */
const provider = (providerId: string, organizationId: string) => ({
  providerId,
  issuer: "https://idp.example.test",
  domain: `${providerId}.example.test`,
  organizationId,
  oidcConfig: {
    clientId: "client-id",
    clientSecret: "client-secret",
    skipDiscovery: true,
    authorizationEndpoint: "https://idp.example.test/authorize",
    tokenEndpoint: "https://idp.example.test/token",
    jwksEndpoint: "https://idp.example.test/jwks",
  },
});

const register = (cookie: string, body: ReturnType<typeof provider>) =>
  fetchWorker("http://localhost/api/auth/sso/register", {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("registering a company's SSO provider", () => {
  it("is refused for an ordinary user, even for their own company", async () => {
    const { cookie, userId } = await session("someone@elsewhere.test");
    const response = await register(cookie, provider("someone-idp", await personalCompany(userId)));
    expect(response.status).toBe(403);
    expect(await env.AUTH_DB.prepare(`select 1 from "ssoProvider" where "providerId" = 'someone-idp'`).first()).toBeNull();
  });

  it("is refused for the operator's address while it isn't verified", async () => {
    const { cookie, userId } = await session("operator@stockroom.test");
    expect((await register(cookie, provider("unverified-idp", await personalCompany(userId)))).status).toBe(403);
  });

  it("links the provider to the company for the verified operator, and gives the redirect URL", async () => {
    const { cookie, userId } = await session("operator@stockroom.test", true);
    const company = await personalCompany(userId);
    const response = await register(cookie, provider("acme-idp", company));
    expect(response.status).toBe(200);
    const { redirectURI } = await response.json<{ redirectURI: string }>();
    expect(redirectURI).toBe(new URL("/api/auth/sso/callback/acme-idp", env.PUBLIC_URL).href);
    const row = await env.AUTH_DB.prepare(`select "organizationId", "domain" from "ssoProvider" where "providerId" = 'acme-idp'`).first();
    expect(row).toEqual({ organizationId: company, domain: "acme-idp.example.test" });
  });

  it("can't link a company the operator isn't a member of", async () => {
    const { cookie } = await session("operator@stockroom.test", true);
    const { userId: otherUser } = await session("owner@another.test");
    const response = await register(cookie, provider("not-yours-idp", await personalCompany(otherUser)));
    expect(response.ok).toBe(false);
    expect(await env.AUTH_DB.prepare(`select 1 from "ssoProvider" where "providerId" = 'not-yours-idp'`).first()).toBeNull();
  });

  it("can't be changed or deleted over HTTP once registered", async () => {
    const { cookie } = await session("operator@stockroom.test", true);
    for (const path of ["/api/auth/sso/update-provider", "/api/auth/sso/delete-provider"]) {
      const response = await fetchWorker(`http://localhost${path}`, {
        method: "POST",
        headers: { cookie, origin, "content-type": "application/json" },
        body: JSON.stringify({ providerId: "acme-idp", domain: "attacker.example" }),
      });
      expect(response.status, path).toBe(404);
    }
    const row = await env.AUTH_DB.prepare(`select "domain" from "ssoProvider" where "providerId" = 'acme-idp'`).first<{ domain: string }>();
    expect(row?.domain).toBe("acme-idp.example.test");
  });
});

describe("the SSO pages", () => {
  it("offer company sign-in on the sign-in page", async () => {
    const page = await fetchWorker("http://localhost/sign-in");
    expect(await page.text()).toContain("Or sign in with your company account");
  });

  it("send a work email from an unknown domain nowhere", async () => {
    const response = await fetchWorker("http://localhost/api/auth/sign-in/sso", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ email: "staff@no-provider.test", callbackURL: "/sign-in" }),
    });
    expect(response.ok).toBe(false);
  });

  it("show /sso-setup to the verified operator only", async () => {
    const stranger = await session("someone@elsewhere.test");
    expect((await fetchWorker("http://localhost/sso-setup", { headers: { cookie: stranger.cookie } })).status).toBe(403);
    const operator = await session("operator@stockroom.test", true);
    const page = await fetchWorker("http://localhost/sso-setup", { headers: { cookie: operator.cookie } });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Link a company");
  });
});
