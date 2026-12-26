import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { env } from "cloudflare:workers";
import { getAuth, isSsoOperator } from "./auth";
import { chosenMembership, listMemberships } from "./membership";
import { PAID_PLANS, PAYING_STATUSES, PLANS } from "../billing/plans";
import { readBilling } from "../billing/store";
import { isAllowedClientMetadataUrl } from "./client-metadata-fetch";
import { SCOPE_DESCRIPTIONS } from "./scopes";

// The pages the OAuth flow sends the browser to: sign in (or create an
// account), pick a company, and approve the connection. Plain HTML from the
// Worker, no framework: each page's small script calls Better Auth's JSON
// endpoints under /api/auth and follows the URL Better Auth returns next.
//
// When Better Auth redirects to one of these pages, it adds a signed query
// (the original authorization request plus `sig`). The pages send it back as
// `oauth_query`, so Better Auth can carry on the same authorization request.

//
// From step 7 there's one more page, outside the OAuth flow: /accept-invitation,
// where someone an admin invited (invite_member) joins the company.

// And /sso-setup, where the operator links a company's identity provider.

export const PAGE_PATHS = ["/sign-in", "/select-company", "/consent", "/accept-invitation", "/sso-setup", "/billing"] as const;

/** Everything user- or client-supplied goes through this before reaching HTML. */
function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// Runs in the browser. It rebuilds the signed query exactly as Better Auth's
// own client does (oauthProviderClient): only `sig`, the `ba_param` list and
// the parameters that list names.
const SHARED_SCRIPT = `
function oauthQuery() {
  const params = new URLSearchParams(location.search);
  if (!params.has("sig")) return undefined;
  const signed = new Set(params.getAll("ba_param"));
  if (signed.size === 0) return undefined;
  const out = new URLSearchParams();
  for (const [key, value] of params) {
    if (key === "sig" || key === "ba_param" || signed.has(key)) out.append(key, value);
  }
  return out.toString();
}
async function post(path, body, withOAuthQuery = true) {
  const query = withOAuthQuery ? oauthQuery() : undefined;
  const response = await fetch("/api/auth" + path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(query ? { ...body, oauth_query: query } : body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error((data && (data.message || data.error_description)) || "Something went wrong. Please try again.");
  }
  return data;
}
function followRedirect(data) {
  if (data && typeof data.url === "string") {
    location.assign(data.url);
    return true;
  }
  return false;
}
function showError(error) {
  const box = document.getElementById("error");
  box.textContent = error instanceof Error ? error.message : String(error);
  box.hidden = false;
}
`;

function page(title: string, body: string, script: string, status = 200): Response {
  // A fresh nonce per response: only our own inline script and style run, so
  // injected markup can't execute even if escaping were ever missed.
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Stockroom</title>
<style nonce="${nonce}">
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; color: #1f2328; }
  h1 { font-size: 1.4rem; } h2 { font-size: 1.1rem; margin-top: 2rem; }
  label { display: block; margin: .75rem 0 .25rem; }
  input[type=email], input[type=password], input[type=text] { width: 100%; padding: .5rem; box-sizing: border-box; }
  button { margin-top: 1rem; padding: .5rem 1rem; }
  .choice { display: flex; gap: .5rem; align-items: center; margin: .5rem 0; }
  #error { color: #b42318; }
  .warning { color: #b42318; border: 1px solid #b42318; padding: .5rem .75rem; } .verified { color: #1a7f37; }
  ul { padding-left: 1.25rem; }
</style>
</head>
<body>
${body}
<p id="error" role="alert" hidden></p>
<script nonce="${nonce}">${SHARED_SCRIPT}${script}</script>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        `style-src 'nonce-${nonce}'`,
        "connect-src 'self'",
        "form-action 'none'",
        "frame-ancestors 'none'",
        "base-uri 'none'",
      ].join("; "),
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  });
}

function errorPage(message: string, status = 400): Response {
  return page("Can't continue", `<h1>Can't continue</h1><p>${escapeHtml(message)}</p>`, "", status);
}

const EXPIRED_LINK =
  "This sign-in link is invalid or has expired. Go back to Claude or ChatGPT and connect again.";

/** The signed query this page was opened with, if Better Auth's signature checks out. */
async function signedQuery(url: URL): Promise<URLSearchParams | null> {
  const query = url.search.slice(1);
  if (!query || !(await verifyOAuthQueryParams(query, env.BETTER_AUTH_SECRET))) return null;
  return new URLSearchParams(query);
}

// The sign-in and sign-up forms, used by /sign-in and /accept-invitation.
const SIGN_IN_FORMS = `<form id="sign-in">
  <label for="si-email">Email</label>
  <input id="si-email" name="email" type="email" autocomplete="email" required>
  <label for="si-password">Password</label>
  <input id="si-password" name="password" type="password" autocomplete="current-password" required>
  <button type="submit">Sign in</button>
</form>
<h2>New here? Create an account</h2>
<form id="sign-up">
  <label for="su-name">Your name</label>
  <input id="su-name" name="name" type="text" autocomplete="name" required maxlength="80">
  <label for="su-email">Email</label>
  <input id="su-email" name="email" type="email" autocomplete="email" required>
  <label for="su-password">Password (at least 8 characters)</label>
  <input id="su-password" name="password" type="password" autocomplete="new-password" required minlength="8">
  <button type="submit">Create account</button>
</form>
<h2>Or sign in with your company account</h2>
<form id="sso">
  <label for="sso-email">Work email</label>
  <input id="sso-email" name="email" type="email" autocomplete="email" required>
  <button type="submit">Continue with company sign-in</button>
</form>`;

// Wires up SIGN_IN_FORMS. `onSignedIn` runs when Better Auth doesn't send the
// browser on somewhere itself.
const SIGN_IN_SCRIPT = (onSignedIn: string) => `
function handle(formId, path, fields) {
  document.getElementById(formId).addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.target);
    const body = {};
    for (const field of fields) body[field] = form.get(field);
    try {
      const data = await post(path, body);
      if (!followRedirect(data)) { ${onSignedIn} }
    } catch (error) {
      showError(error);
    }
  });
}
handle("sign-in", "/sign-in/email", ["email", "password"]);
handle("sign-up", "/sign-up/email", ["name", "email", "password"]);
// Company sign-in: Better Auth picks the company's provider from the email's
// domain and sends the browser there. If a connection from Claude or ChatGPT
// is in progress, post() sends its signed query along and Better Auth carries
// the connection on after the identity provider sends the user back;
// otherwise they come back to this page.
document.getElementById("sso").addEventListener("submit", async (event) => {
  event.preventDefault();
  const email = new FormData(event.target).get("email");
  try {
    const data = await post("/sign-in/sso", { email, callbackURL: location.pathname + location.search });
    if (!followRedirect(data)) showError("Your company's sign-in page couldn't be opened. Try again.");
  } catch (error) {
    showError(error);
  }
});
`;

function signInPage(): Response {
  return page(
    "Sign in",
    `<h1>Sign in to Stockroom</h1>
${SIGN_IN_FORMS}
<p id="done" hidden>You're signed in. You can close this tab.</p>`,
    SIGN_IN_SCRIPT(`document.getElementById("done").hidden = false;`),
  );
}

const INVALID_INVITATION =
  "This invitation link is invalid, has expired or has already been used. Ask the admin who invited you for a new one.";

/**
 * Where an invited person joins a company. They must be signed in as the
 * address the invitation was sent to, and that address must be verified.
 * This page explains each case; the accept itself goes to the organization
 * plugin's own endpoint, which checks all of it again before adding them.
 */
async function acceptInvitationPage(request: Request, url: URL): Promise<Response> {
  const id = url.searchParams.get("id") ?? "";
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(id)) return errorPage(INVALID_INVITATION);
  const invitation = await env.AUTH_DB.prepare(
    `select i."email", i."role", i."status", i."expiresAt", o."name" as "organizationName"
       from "invitation" i join "organization" o on o."id" = i."organizationId"
      where i."id" = ?`,
  )
    .bind(id)
    .first<{ email: string; role: string | null; status: string; expiresAt: string | number; organizationName: string }>();
  if (!invitation || invitation.status !== "pending" || new Date(invitation.expiresAt) <= new Date()) {
    return errorPage(INVALID_INVITATION);
  }

  const company = escapeHtml(invitation.organizationName);
  const role = escapeHtml(invitation.role ?? "member");
  const session = await getAuth().api.getSession({ headers: request.headers });

  if (!session) {
    return page(
      "Accept invitation",
      `<h1>Join ${company}</h1>
<p>You've been invited to join <strong>${company}</strong> as ${role}. Sign in with the email address the invitation was sent to.</p>
${SIGN_IN_FORMS}`,
      SIGN_IN_SCRIPT("location.reload();"),
    );
  }

  // The invited address isn't shown: whoever holds the link learns only
  // whether they're signed in as the right person.
  if (session.user.email.toLowerCase() !== invitation.email.toLowerCase()) {
    return page(
      "Wrong account",
      `<h1>This invitation is for someone else</h1>
<p>You're signed in as <strong>${escapeHtml(session.user.email)}</strong>, but this invitation to ${company} was sent to a different address. Sign out, then sign in with the invited address.</p>
<button id="sign-out" type="button">Sign out</button>`,
      `
document.getElementById("sign-out").addEventListener("click", async () => {
  try { await post("/sign-out", {}, false); location.reload(); } catch (error) { showError(error); }
});
`,
      403,
    );
  }

  if (!session.user.emailVerified) {
    return errorPage(
      `Your email address (${session.user.email}) hasn't been verified, so you can't accept this invitation yet. ` +
        "This server doesn't send verification emails, so it can't check the address itself. Ask the admin of " +
        `${invitation.organizationName} who invited you: your company may sign you in through its own sign-in (SSO), ` +
        "or Stockroom's operator can confirm your address.",
      403,
    );
  }

  return page(
    "Accept invitation",
    `<h1>Join ${company}?</h1>
<p>You're signed in as <strong>${escapeHtml(session.user.email)}</strong>. You've been invited to join <strong>${company}</strong> as ${role}.</p>
<div id="invitation" data-id="${escapeHtml(id)}">
<button id="accept" type="button">Accept</button>
<button id="decline" type="button">Decline</button>
</div>
<p id="done" hidden></p>`,
    `
const invitationId = document.getElementById("invitation").dataset.id;
function finish(text) {
  document.getElementById("invitation").hidden = true;
  const done = document.getElementById("done");
  done.textContent = text;
  done.hidden = false;
}
document.getElementById("accept").addEventListener("click", async () => {
  try {
    await post("/organization/accept-invitation", { invitationId }, false);
    finish("You've joined. To work in this company from Claude or ChatGPT, connect Stockroom again and choose it when asked.");
  } catch (error) { showError(error); }
});
document.getElementById("decline").addEventListener("click", async () => {
  try {
    await post("/organization/reject-invitation", { invitationId }, false);
    finish("You've declined the invitation. You can close this tab.");
  } catch (error) { showError(error); }
});
`,
  );
}

async function selectCompanyPage(request: Request, url: URL): Promise<Response> {
  if (!(await signedQuery(url))) return errorPage(EXPIRED_LINK);
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return Response.redirect(new URL(`/sign-in${url.search}`, url).href, 303);

  const memberships = await listMemberships(env.AUTH_DB, session.user.id);
  const choices = memberships
    .map(
      (m, index) => `<label class="choice"><input type="radio" name="organizationId" value="${escapeHtml(m.organizationId)}"${index === 0 ? " checked" : ""}> ${escapeHtml(m.organizationName)} <small>(${escapeHtml(m.role)})</small></label>`,
    )
    .join("\n");
  return page(
    "Choose a company",
    `<h1>Which company are you connecting?</h1>
<p>The app you're connecting will work with this company's data only. To use another company, connect again.</p>
<form id="pick">${choices}<button type="submit">Continue</button></form>`,
    `
document.getElementById("pick").addEventListener("submit", async (event) => {
  event.preventDefault();
  const organizationId = new FormData(event.target).get("organizationId");
  try {
    // Make it the session's active company (without the signed query, so this
    // call doesn't restart the flow), then let Better Auth carry on.
    await post("/organization/set-active", { organizationId }, false);
    followRedirect(await post("/oauth2/continue", { postLogin: true }));
  } catch (error) {
    showError(error);
  }
});
`,
  );
}

// Plain-English meanings for the scopes a client can ask for.
const SCOPE_TEXT: Record<string, string> = {
  openid: "Confirm who you are",
  profile: "See your name",
  email: "See your email address",
  offline_access: "Stay connected without asking you to sign in again",
  ...SCOPE_DESCRIPTIONS,
};

/**
 * Step 16: what the consent page says about the app asking (threat model R2).
 * Where the sign-in code will be sent, and whether the app is one we verified
 * (Claude or ChatGPT, identified by their client metadata documents) or one
 * that registered itself, whose name it chose. The spec asks consent pages to
 * show the redirect URI's host, so a look-alike name can't hide where the code goes.
 */
export function describeClient(clientId: string, redirectUri: string | null): { host: string; verified: boolean; notice: string } {
  let host = "an unknown address";
  try {
    if (redirectUri) host = new URL(redirectUri).host;
  } catch {
    // keep "an unknown address"
  }
  const verified = isAllowedClientMetadataUrl(clientId);
  const notice = verified
    ? `Verified app: identified by ${new URL(clientId).hostname}.`
    : "Unverified app: it registered itself and chose its own name. Allow it only if you started this sign-in yourself, from a tool on your own computer.";
  return { host, verified, notice };
}

async function consentPage(request: Request, url: URL): Promise<Response> {
  const query = await signedQuery(url);
  if (!query) return errorPage(EXPIRED_LINK);
  const auth = getAuth();
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return Response.redirect(new URL(`/sign-in${url.search}`, url).href, 303);

  const clientId = query.get("client_id") ?? "";
  let clientName = clientId;
  try {
    const client = await auth.api.getOAuthClientPublic({
      query: { client_id: clientId },
      headers: request.headers,
    });
    if (typeof client.client_name === "string" && client.client_name) clientName = client.client_name;
  } catch {
    return errorPage("The app asking to connect isn't recognised. Go back to it and connect again.");
  }
  // The organization plugin adds activeOrganizationId to every session, but
  // the inferred session type here leaves it out, so we name it ourselves.
  // chosenMembership checks it's a company the user really belongs to.
  const { activeOrganizationId } = session.session as { activeOrganizationId?: string | null };
  const membership = await chosenMembership(env.AUTH_DB, session.user.id, activeOrganizationId);
  if (!membership) return errorPage("Choose which company to connect first. Go back to the app and connect again.");

  const about = describeClient(clientId, query.get("redirect_uri"));
  const scopes = (query.get("scope") ?? "").split(" ").filter(Boolean);
  const scopeList = scopes.map((scope) => `<li>${escapeHtml(SCOPE_TEXT[scope] ?? scope)}</li>`).join("");
  return page(
    "Allow access",
    `<h1>Allow ${escapeHtml(clientName)} to use Stockroom?</h1>
<p>It will act as <strong>${escapeHtml(session.user.email)}</strong> in <strong>${escapeHtml(membership.organizationName)}</strong>, with your role there (${escapeHtml(membership.role)}).</p>
${scopeList ? `<p>It will be able to:</p><ul>${scopeList}<li>Use this server's tools on your behalf</li></ul>` : ""}
<p class="${about.verified ? "verified" : "warning"}"><strong>${escapeHtml(about.notice)}</strong></p>
<p>If you allow it, your sign-in is sent to <strong>${escapeHtml(about.host)}</strong>.</p>
<p><small>App ID: ${escapeHtml(clientId)}</small></p>
<button id="allow" type="button">Allow</button>
<button id="deny" type="button">Deny</button>`,
    `
async function answer(accept) {
  try {
    followRedirect(await post("/oauth2/consent", { accept }));
  } catch (error) {
    showError(error);
  }
}
document.getElementById("allow").addEventListener("click", () => answer(true));
document.getElementById("deny").addEventListener("click", () => answer(false));
`,
  );
}

/**
 * Where the operator links a company's OIDC identity provider to that company.
 * Only for the operator (SSO_OPERATOR_EMAILS, verified), and only for
 * companies they're an admin of: the SSO plugin requires that too. The
 * registration itself goes to the plugin's own /sso/register endpoint.
 */
async function ssoSetupPage(request: Request): Promise<Response> {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) {
    return page(
      "Company sign-in setup",
      `<h1>Company sign-in setup</h1><p>Sign in first, then open this page again.</p>${SIGN_IN_FORMS}`,
      SIGN_IN_SCRIPT("location.reload();"),
    );
  }
  if (!isSsoOperator(session.user)) {
    return errorPage("Only Stockroom's operator can link a company's sign-in. If your company wants SSO, ask Stockroom.", 403);
  }
  const adminOf = (await listMemberships(env.AUTH_DB, session.user.id)).filter((m) => m.role === "admin");
  if (adminOf.length === 0) {
    return errorPage("You need to be an admin of the company you're linking. Ask one of its admins to invite you as an admin.", 403);
  }
  const companies = adminOf
    .map((m) => `<option value="${escapeHtml(m.organizationId)}">${escapeHtml(m.organizationName)}</option>`)
    .join("");
  return page(
    "Company sign-in setup",
    `<h1>Link a company's sign-in (OIDC)</h1>
<p>Its staff will sign in through their own identity provider and join the company as members. Add the provider's https origin to SSO_TRUSTED_ISSUERS first.</p>
<form id="register">
  <label for="org">Company</label>
  <select id="org" name="organizationId">${companies}</select>
  <label for="provider-id">Provider ID (lowercase letters, digits and hyphens)</label>
  <input id="provider-id" name="providerId" type="text" required pattern="[a-z0-9-]{3,40}">
  <label for="issuer">Issuer URL (from the identity provider)</label>
  <input id="issuer" name="issuer" type="text" required placeholder="https://dev-123456.okta.com">
  <label for="domain">The company's email domain</label>
  <input id="domain" name="domain" type="text" required placeholder="bigretailer.com">
  <label for="client-id">Client ID</label>
  <input id="client-id" name="clientId" type="text" required>
  <label for="client-secret">Client secret</label>
  <input id="client-secret" name="clientSecret" type="password" required>
  <button type="submit">Link</button>
</form>
<p id="done" hidden></p>`,
    `
document.getElementById("register").addEventListener("submit", async (event) => {
  event.preventDefault();
  const f = new FormData(event.target);
  try {
    const data = await post("/sso/register", {
      providerId: f.get("providerId"),
      issuer: f.get("issuer"),
      domain: f.get("domain"),
      organizationId: f.get("organizationId"),
      oidcConfig: { clientId: f.get("clientId"), clientSecret: f.get("clientSecret") },
    }, false);
    event.target.hidden = true;
    const done = document.getElementById("done");
    done.textContent = "Linked. Now add this redirect URL to the app at the identity provider: " + (data && data.redirectURI ? data.redirectURI : "(not returned)");
    done.hidden = false;
  } catch (error) {
    showError(error);
  }
});
`,
  );
}

/**
 * Step 20: the plans page, for admins. The buttons ask the server for a Stripe
 * page and go there; card details are only ever typed on Stripe's own site.
 */
async function billingPage(request: Request): Promise<Response> {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) {
    return page("Sign in", `<h1>Sign in to manage your plan</h1>\n${SIGN_IN_FORMS}`, SIGN_IN_SCRIPT("location.reload();"));
  }
  const adminOf = (await listMemberships(env.AUTH_DB, session.user.id)).filter((m) => m.role === "admin");
  if (adminOf.length === 0) return errorPage("Only a company's admin can see and change its plan. Ask one of yours.", 403);

  const sections = await Promise.all(
    adminOf.map(async (company) => {
      const billing = await readBilling(company.organizationId);
      const id = escapeHtml(company.organizationId);
      const subscribed = billing.subscriptionId !== null && PAYING_STATUSES.has(billing.status);
      const buttons = subscribed
        ? `<button data-action="portal" data-org="${id}">Manage subscription</button>`
        : PAID_PLANS.map(
            (plan) =>
              `<button data-action="checkout" data-org="${id}" data-plan="${plan}">${PLANS[plan].name}: $${PLANS[plan].monthlyUsd} a month, ${PLANS[plan].monthlyUnits.toLocaleString("en-US")} units</button>`,
          ).join(" ");
      return `<h2>${escapeHtml(company.organizationName)}</h2><p>Current plan: <strong>${PLANS[billing.plan].name}</strong></p>${buttons}`;
    }),
  );
  const done = new URL(request.url).searchParams.get("checkout") === "done";
  return page(
    "Plans",
    `<h1>Plans</h1>
${done ? "<p>Thanks. Your plan changes once Stripe confirms the payment; reload in a moment.</p>" : ""}
<p>Stripe test mode: no real money moves.</p>
${sections.join("\n")}`,
    `
for (const button of document.querySelectorAll("button[data-action]")) {
  button.addEventListener("click", async () => {
    const { action, org, plan } = button.dataset;
    button.disabled = true;
    try {
      const response = await fetch("/billing/" + action, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ organizationId: org, plan }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message);
      location.assign(data.url);
    } catch (error) {
      button.disabled = false;
      showError(error);
    }
  });
}
`,
  );
}

/** Serves the sign-in pages; returns null for any other path. */
export async function handlePage(request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  if (!(PAGE_PATHS as readonly string[]).includes(url.pathname)) return null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  }
  switch (url.pathname) {
    case "/sign-in":
      return signInPage();
    case "/select-company":
      return selectCompanyPage(request, url);
    case "/accept-invitation":
      return acceptInvitationPage(request, url);
    case "/sso-setup":
      return ssoSetupPage(request);
    case "/billing":
      return billingPage(request);
    default:
      return consentPage(request, url);
  }
}
