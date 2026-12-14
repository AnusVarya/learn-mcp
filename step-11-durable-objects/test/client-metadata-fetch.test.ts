import { describe, expect, it } from "vitest";
import { fetchClientMetadataResource, isAllowedClientMetadataUrl } from "../src/auth/client-metadata-fetch";

// The CIMD fetch is a security boundary: it decides which URLs a sign-in
// request can make this Worker fetch. These cases pin that decision down.
describe("client metadata URL allowlist", () => {
  it.each([
    "https://claude.ai/oauth/mcp-oauth-client-metadata",
    "https://chatgpt.com/oauth/abc123/client.json",
  ])("allows %s", (url) => {
    expect(isAllowedClientMetadataUrl(url)).toBe(true);
  });

  it.each([
    ["plain http", "http://claude.ai/oauth/client.json"],
    ["another host", "https://example.com/client.json"],
    ["a look-alike subdomain", "https://claude.ai.evil.example/client.json"],
    ["a subdomain of an allowed host", "https://evil.claude.ai/client.json"],
    ["an explicit port", "https://claude.ai:8443/client.json"],
    ["credentials in the URL", "https://user:pass@claude.ai/client.json"],
    ["a private address", "https://127.0.0.1/client.json"],
    ["not a URL", "claude.ai"],
  ])("refuses %s", (_case, url) => {
    expect(isAllowedClientMetadataUrl(url)).toBe(false);
  });

  it("refuses to fetch a URL outside the allowlist, before any network call", async () => {
    await expect(fetchClientMetadataResource("https://example.com/client.json")).rejects.toThrow(
      /not an allowed client host/,
    );
  });

  it("refuses methods other than GET and HEAD", async () => {
    await expect(
      fetchClientMetadataResource("https://claude.ai/oauth/client.json", { method: "POST" }),
    ).rejects.toThrow(/only GET and HEAD/);
  });
});
