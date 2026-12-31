import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

// With Client ID Metadata Documents (CIMD), an AI app's client_id is the URL of
// a JSON document it hosts, so our server fetches whatever URL a sign-in
// request names. Without limits, anyone could make the Worker fetch any URL
// (server-side request forgery). Better Auth leaves this transport to us on
// Workers, so it allows only the apps we expect and never follows a redirect.

/**
 * The hosts whose client metadata documents we fetch: Claude's and ChatGPT's.
 * Another MCP client can still connect through Dynamic Client Registration.
 * Add a host here only after checking that it is the client's real domain.
 */
export const CLIENT_METADATA_HOSTS: ReadonlySet<string> = new Set(["claude.ai", "chatgpt.com"]);

/** True only for an https:// URL on an allowed host, with no port or credentials. */
export function isAllowedClientMetadataUrl(value: string | URL): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    CLIENT_METADATA_HOSTS.has(url.hostname)
  );
}

/**
 * The fetch the CIMD plugin uses for metadata documents and the jwks_uri they
 * name. It also needs the `global_fetch_strictly_public` compatibility flag
 * (wrangler.jsonc), which stops any fetch from this Worker reaching a private
 * address, even if DNS for an allowed host were pointed at one.
 */
export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const url = input instanceof Request ? input.url : input.toString();
  if (!isAllowedClientMetadataUrl(url)) {
    throw new Error(`Refusing to fetch client metadata from ${url}: not an allowed client host.`);
  }
  const method = (init?.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    throw new Error(`Refusing ${method} for client metadata: only GET and HEAD are used.`);
  }
  // Better Auth asks for redirect: "error", which Workers don't support, so we
  // use "manual": a redirect comes back as a 3xx response, which the plugin
  // rejects, instead of being followed to a host we never checked.
  return fetch(url, {
    method,
    headers: init?.headers,
    signal: init?.signal,
    redirect: "manual",
  });
};
