import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { env } from "cloudflare:workers";
import { getAuth } from "./auth";
import { chosenMembership, listMemberships } from "./membership";

// The pages the OAuth flow sends the browser to: sign in (or create an
// account), pick a company, and approve the connection. Plain HTML from the
// Worker, no framework: each page's small script calls Better Auth's JSON
// endpoints under /api/auth and follows the URL Better Auth returns next.
//
// When Better Auth redirects to one of these pages, it adds a signed query
// (the original authorization request plus `sig`). The pages send it back as
// `oauth_query`, so Better Auth can carry on the same authorization request.

export const PAGE_PATHS = ["/sign-in", "/select-company", "/consent"] as const;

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

function signInPage(): Response {
  return page(
    "Sign in",
    `<h1>Sign in to Stockroom</h1>
<form id="sign-in">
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
<p id="done" hidden>You're signed in. You can close this tab.</p>`,
    `
function handle(formId, path, fields) {
  document.getElementById(formId).addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.target);
    const body = {};
    for (const field of fields) body[field] = form.get(field);
    try {
      const data = await post(path, body);
      if (!followRedirect(data)) document.getElementById("done").hidden = false;
    } catch (error) {
      showError(error);
    }
  });
}
handle("sign-in", "/sign-in/email", ["email", "password"]);
handle("sign-up", "/sign-up/email", ["name", "email", "password"]);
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
};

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

  const scopes = (query.get("scope") ?? "").split(" ").filter(Boolean);
  const scopeList = scopes.map((scope) => `<li>${escapeHtml(SCOPE_TEXT[scope] ?? scope)}</li>`).join("");
  return page(
    "Allow access",
    `<h1>Allow ${escapeHtml(clientName)} to use Stockroom?</h1>
<p>It will act as <strong>${escapeHtml(session.user.email)}</strong> in <strong>${escapeHtml(membership.organizationName)}</strong>, with your role there (${escapeHtml(membership.role)}).</p>
${scopeList ? `<p>It will be able to:</p><ul>${scopeList}<li>Use this server's tools on your behalf</li></ul>` : ""}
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
    default:
      return consentPage(request, url);
  }
}
