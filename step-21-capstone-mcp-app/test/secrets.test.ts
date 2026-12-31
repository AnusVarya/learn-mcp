import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import devVarsExample from "../.dev.vars.example?raw";
import envExample from "../.env.example?raw";
import envProductionExample from "../.env.production.example?raw";
import envStagingExample from "../.env.staging.example?raw";
import wranglerConfig from "../wrangler.jsonc?raw";
import { logSafely, redact } from "../src/db/safe-error";
import { connect, rpc, TEST_TENANT } from "./helpers";

// Step 16: no secret in code, config, logs, errors or tool results (threat
// model R11). SECURITY.md says how to rotate each one.

/** Everything committed that the Worker or its scripts are built from, as text. */
const COMMITTED: Record<string, string> = {
  ...import.meta.glob(["../src/**/*.ts", "../scripts/**/*.ts", "../db/**/*.sql", "../migrations/*.sql", "../skills/**/*.md"], {
    query: "?raw",
    import: "default",
    eager: true,
  }),
  "../wrangler.jsonc": wranglerConfig,
  "../.dev.vars.example": devVarsExample,
  "../.env.example": envExample,
  // Step 18: the per-environment examples are committed too.
  "../.env.production.example": envProductionExample,
  "../.env.staging.example": envStagingExample,
};

/** Shapes a real secret has. The examples' placeholders (PASSWORD, replace-with-...) don't match. */
const SECRET_SHAPES: Array<[string, RegExp]> = [
  // Not the examples' PASSWORD, a test's x, a local Postgres's default, or code that builds one (${...}).
  ["connection string with a password", /postgres(ql)?:\/\/[^:\s/@]+:(?!PASSWORD@|x@|postgres@localhost|\$\{)[^@\s]{6,}@/i],
  ["webhook secret", /whsec_[A-Za-z0-9+/]{24,}/],
  ["Neon API key", /\bnapi_[a-z0-9]{20,}/i],
  ["JWT", /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/],
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  // Step 17: the evals' Claude API key (evals/README.md).
  ["Anthropic API key", /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ["secret value in an example file", /^(BETTER_AUTH_SECRET|CONFIRMATION_KEY|CONNECTOR_PASSWORD|NEON_API_KEY|WORKERS_AI_API_TOKEN|ANTHROPIC_API_KEY|EVALS_MCP_TOKEN)=(?!replace-|$)\S+/m],
];

describe("secrets in what's committed", () => {
  it("reads every source, script, migration, skill and config file", () => {
    expect(Object.keys(COMMITTED).length).toBeGreaterThan(40);
  });

  it("finds none", () => {
    const found = Object.entries(COMMITTED).flatMap(([file, text]) =>
      SECRET_SHAPES.filter(([, shape]) => shape.test(text)).map(([what]) => `${file}: ${what}`),
    );
    expect(found).toEqual([]);
  });

  it("would find one: the check isn't blind", () => {
    const planted = "CONNECTION=postgresql://stockroom_app:s3cret-Pa55word@ep-x.neon.tech/neondb\nBETTER_AUTH_SECRET=abc123def456";
    expect(SECRET_SHAPES.filter(([, shape]) => shape.test(planted)).map(([what]) => what)).toEqual([
      "connection string with a password",
      "secret value in an example file",
    ]);
  });
});

describe("secrets and personal data in logs and errors", () => {
  const JWT = "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ1MSIsImF1ZCI6Im1jcCJ9.c2lnbmF0dXJlc2lnbmF0dXJlc2ln";

  it("are taken out of an error's message before it's logged", () => {
    const message =
      `fetch https://api.example.com/v1?key=AbCd1234&x=1 failed for ayesha.khan@karachi-foods.pk with Bearer ${JWT}; ` +
      "postgres://neondb_owner:hunter2hunter2@ep-x.neon.tech/neondb whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw " +
      "key Q2xvdWRmbGFyZUFQSVRva2VuMTIzNDU2Nzg5MEFCQ0RF, import 3f2b8c1e-9d4a-4b7e-8f21-6a5c0d9e1b23";
    const cleaned = redact(message);
    for (const secret of ["AbCd1234", "ayesha.khan", JWT, "hunter2", "MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", "Q2xvdWRmbGFyZUFQSVRva2VuMTIzNDU2Nzg5MEFCQ0RF"]) {
      expect(cleaned).not.toContain(secret);
    }
    // What helps find a bug stays: the host, and IDs such as an import's UUID.
    expect(cleaned).toContain("api.example.com");
    expect(cleaned).toContain("3f2b8c1e-9d4a-4b7e-8f21-6a5c0d9e1b23");
    expect(redact("x".repeat(1000)).length).toBeLessThanOrEqual(300);
  });

  it("never reach the logs through logSafely", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    logSafely("something failed", new Error(`password reset for owner@client.pk with token ${JWT}`));
    const logged = JSON.stringify(errors.mock.calls);
    errors.mockRestore();
    expect(logged).not.toContain("owner@client.pk");
    expect(logged).not.toContain(JWT);
  });
});

describe("the server's own secrets in tool results", () => {
  it("never appear: not in the tool list, nor in what tools answer, nor in their errors", async () => {
    const secrets = [env.BETTER_AUTH_SECRET, env.CONFIRMATION_KEY].filter((s): s is string => typeof s === "string" && s.length >= 16);
    expect(secrets.length).toBe(2);
    const client = await connect();
    const answers = [
      await client.listTools(),
      await client.callTool({ name: "list_my_companies", arguments: {} }),
      await client.callTool({ name: "list_company_members", arguments: {} }),
      // A confirmation: sealed with CONFIRMATION_KEY, which must not be in it.
      (await rpc(TEST_TENANT, "tools/call", { name: "remove_member", arguments: { email: "a@example.com" } })).result,
      // An error: arguments that don't fit.
      await client.callTool({ name: "remove_member", arguments: { email: "not an email" } }),
    ];
    await client.close();
    const all = JSON.stringify(answers);
    for (const secret of secrets) expect(all).not.toContain(secret);
  });
});
