import { describe, expect, it } from "vitest";
import { describeClient } from "../src/auth/pages";
import { isLoopbackRedirect } from "../src/auth/registration";
import { fetchWorker } from "./helpers";

// Step 16, threat model R2: consent phishing through open client registration.
// Anyone may register an OAuth client by themselves (Dynamic Client
// Registration), so it could call itself "Claude" and ask for codes to be sent
// to its own server. Two guards: a self-registered client may only use
// redirect URIs on the user's own computer, and the consent page says where
// the code goes and whether the app is verified.

const register = (redirectUris: string[], name = "Claude") =>
  fetchWorker("http://localhost/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    }),
  });

describe("registering an OAuth client by itself", () => {
  it("is refused for a redirect URI on anyone else's server, even with a trusted-looking name", async () => {
    const response = await register(["https://attacker.example/callback"]);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_redirect_uri" });
  });

  it("is refused when even one of its redirect URIs isn't on this computer", async () => {
    expect((await register(["http://localhost:6274/oauth/callback", "https://attacker.example/cb"])).status).toBe(400);
  });

  it("is allowed for the MCP Inspector's loopback redirect", async () => {
    const response = await register(["http://localhost:6274/oauth/callback"], "MCP Inspector");
    expect(response.status).toBeLessThan(300);
    expect(await response.json()).toMatchObject({ client_id: expect.any(String) });
  });

  it("counts only real loopback addresses as this computer", () => {
    for (const ok of ["http://localhost:6274/cb", "http://127.0.0.1:3000/cb", "http://[::1]:8080/cb", "https://localhost/cb"]) expect(isLoopbackRedirect(ok), ok).toBe(true);
    for (const bad of ["https://localhost.attacker.example/cb", "http://127.0.0.1.nip.io/cb", "http://user:pw@localhost/cb", "javascript:alert(1)", "myapp://cb", 42]) {
      expect(isLoopbackRedirect(bad), String(bad)).toBe(false);
    }
  });
});

describe("what the consent page says about the app", () => {
  it("names Claude or ChatGPT as verified, by the site that identifies them", () => {
    const about = describeClient("https://claude.ai/oauth/mcp-oauth-client-metadata", "https://claude.ai/api/mcp/auth_callback");
    expect(about).toMatchObject({ verified: true, host: "claude.ai" });
    expect(about.notice).toContain("Verified app: identified by claude.ai");
  });

  it("warns that a self-registered app chose its own name, and shows where the code would go", () => {
    const about = describeClient("pQ3mZ8vX1rT6kL2n", "http://localhost:6274/oauth/callback");
    expect(about).toMatchObject({ verified: false, host: "localhost:6274" });
    expect(about.notice).toMatch(/^Unverified app: it registered itself and chose its own name/);
  });

  it("doesn't trust a client ID that only looks like Claude's", () => {
    expect(describeClient("https://claude.ai.attacker.example/meta", "https://attacker.example/cb").verified).toBe(false);
  });
});
