import { describe, expect, it } from "vitest";
import { toAuthInfo } from "../src/tenant/context";
import { tenant } from "./helpers";

// Step 16: a user's access token was issued for this server only (its
// audience), so it must never be sent on to another service. The MCP spec
// forbids this "token passthrough", and the threat model lists it (R4).
// Today nothing here sends a token anywhere; these tests keep it that way.
//
// Two guards. The token isn't carried past the /mcp gate at all (toAuthInfo),
// and no source file may read it or put an Authorization header on a request
// it sends. A change that needs to call another service with credentials must
// use the server's own, and change this test on purpose, in review.

/** Every TypeScript file the Worker is built from, as text. */
const SOURCES = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true });

/** Each line of `source` that matches `pattern`, with its file and line number, for a readable failure. */
function findAll(pattern: RegExp): string[] {
  const found: string[] = [];
  for (const [file, source] of Object.entries(SOURCES)) {
    if (file.includes("/generated/")) continue; // built widget pages and skills, not code we write
    source.split("\n").forEach((line, index) => {
      if (line.trim().startsWith("//")) return; // comments may talk about tokens
      if (pattern.test(line)) found.push(`${file}:${index + 1}: ${line.trim()}`);
    });
  }
  return found;
}

describe("no user token is passed on", () => {
  it("checks a non-empty set of source files", () => {
    expect(Object.keys(SOURCES).length).toBeGreaterThan(50);
    expect(Object.keys(SOURCES)).toContain("../src/index.ts");
  });

  it("isn't carried past the /mcp gate: the AuthInfo tools receive has no token in it", () => {
    const claims = { sub: "u1", org_id: "o1", azp: "https://claude.ai/oauth/mcp-oauth-client-metadata", scope: "stockroom:read", exp: 2_000_000_000 };
    const info = toAuthInfo(claims, tenant("u1", "o1", "member"), "https://example.test/mcp", "https://example.test/.well-known/oauth-protected-resource/mcp");
    expect(info.token).toBe("");
    expect(JSON.stringify(info)).not.toMatch(/eyJ/); // no JWT anywhere in it
    expect(info.scopes).toEqual(["stockroom:read"]);
  });

  it("is never read from AuthInfo by any source file", () => {
    expect(findAll(/authInfo\??\.token\b/)).toEqual([]);
  });

  it("is never read from a request's Authorization header outside Better Auth", () => {
    expect(findAll(/headers\.get\(\s*["']authorization["']/i)).toEqual([]);
  });

  it("is never put in an Authorization header on a request this Worker sends", () => {
    expect(findAll(/["']?\bauthorization["']?\s*:/i)).toEqual([]);
    expect(findAll(/\.(set|append)\(\s*["']authorization["']/i)).toEqual([]);
  });
});
