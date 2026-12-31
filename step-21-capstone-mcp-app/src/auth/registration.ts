// Step 16: who may register an OAuth client by themselves (threat model R2).
//
// Dynamic Client Registration is open (plugins.ts), as MCP's fallback for
// clients without a client metadata document. Open, it lets anyone register an
// app called "Claude" whose redirect URI is their own server, send someone the
// sign-in link, and receive the code if that person clicks Allow.
//
// Claude and ChatGPT don't register: they sign in with their client metadata
// documents (CIMD), fetched only from claude.ai and chatgpt.com. The one
// client that needs to register is the MCP Inspector, which runs on the
// developer's own computer. So a self-registered client may only send codes
// back to that computer: loopback redirect URIs and nothing else.

/** True for http(s) URLs on this computer: localhost, 127.0.0.1 or [::1], any port. */
export function isLoopbackRedirect(value: unknown): boolean {
  if (typeof value !== "string") return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (url.protocol === "http:" || url.protocol === "https:") && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && url.username === "" && url.password === "";
}

/**
 * The 400 answer (RFC 7591's invalid_redirect_uri) for a registration whose
 * redirect URIs aren't all loopback, or null when it may go ahead to Better
 * Auth. Reads a copy of the body, so the original request is untouched.
 */
export async function refuseRegistration(request: Request): Promise<Response | null> {
  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    return null; // not JSON: Better Auth answers that itself
  }
  const uris = (body as { redirect_uris?: unknown })?.redirect_uris;
  if (Array.isArray(uris) && uris.length > 0 && uris.every(isLoopbackRedirect)) return null;
  return new Response(
    JSON.stringify({
      error: "invalid_redirect_uri",
      error_description:
        "Apps that register themselves may only use redirect URIs on this computer (localhost, 127.0.0.1 or [::1]). Claude and ChatGPT connect without registering.",
    }),
    { status: 400, headers: { "content-type": "application/json", "cache-control": "no-store" } },
  );
}
