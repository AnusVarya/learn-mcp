import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { fetchWorker } from "./helpers";

const METADATA_URL = new URL("/.well-known/oauth-protected-resource/mcp", env.PUBLIC_URL).href;

// A JSON-RPC request, as an MCP client would send it.
const listTools = {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
};

describe("/mcp requires a valid access token", () => {
  it("answers 401 with the discovery pointer when there is no token", async () => {
    const response = await fetchWorker("http://localhost/mcp", listTools);
    expect(response.status).toBe(401);
    // This header is how Claude and ChatGPT find where to sign in (RFC 9728).
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain("resource_metadata=");
    expect(challenge).toContain("/.well-known/oauth-protected-resource");
  });

  it("answers 401 invalid_token for a token that isn't ours", async () => {
    const response = await fetchWorker("http://localhost/mcp", {
      ...listTools,
      headers: { ...listTools.headers, authorization: "Bearer not-a-real-token" },
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("invalid_token");
  });

  it("serves the protected resource metadata the 401 points to", async () => {
    const response = await fetchWorker("http://localhost/.well-known/oauth-protected-resource/mcp");
    expect(response.status).toBe(200);
    const metadata = await response.json<{ resource: string; authorization_servers: string[] }>();
    expect(metadata.resource).toBe(new URL("/mcp", env.PUBLIC_URL).href);
    expect(metadata.authorization_servers).toEqual([new URL("/api/auth", env.PUBLIC_URL).href]);
  });
});

// What happens after the token is verified (membership, role, the tenant
// context) is tested in tenant-context.test.ts.
