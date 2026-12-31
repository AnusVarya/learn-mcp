import { readFileSync } from "node:fs";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Run the tests inside workerd, the same runtime as production, using the
// Worker's own entry point and compatibility settings from wrangler.jsonc.
export default defineConfig(async () => {
  // The Postgres database for this run, from scripts/test.ts (npm test), which
  // creates it, applies the migrations and sets the connector's password.
  // Running Vitest directly would test against whatever .env names, so refuse.
  const connectorUrl = process.env.TEST_CONNECTOR_DATABASE_URL;
  const ownerUrl = process.env.TEST_OWNER_DATABASE_URL;
  if (!connectorUrl || !ownerUrl) {
    throw new Error("Run the tests with `npm test`, which gives them a database of their own.");
  }
  if (connectorUrl === devHyperdriveUrl()) {
    throw new Error("The test database is your dev branch from .env. The tests need a database of their own.");
  }

  // The D1 migrations, read here in Node.js and handed to the tests as a
  // binding, because the tests run in workerd where they can't read files.
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        // No remote bindings, so the tests need no Cloudflare login.
        remoteBindings: false,
        miniflare: {
          // The Worker's HYPERDRIVE binding reaches the run's database as
          // stockroom_app, the connector role, as it does in production.
          hyperdrives: { HYPERDRIVE: connectorUrl },
          bindings: {
            TEST_MIGRATIONS: migrations,
            // For tests that act as the owner (planting rows, checking
            // roles) or as the connector without the Worker's code.
            TEST_OWNER_DATABASE_URL: ownerUrl,
            TEST_CONNECTOR_DATABASE_URL: connectorUrl,
            // Off, so tests about other things never run out of units.
            // test/usage.test.ts turns it on.
            USAGE_LIMITS: "off",
            // Made-up Stripe secrets. test/billing.test.ts signs its own events.
            STRIPE_SECRET_KEY: "sk_test_not_a_real_key",
            STRIPE_WEBHOOK_SECRET: "whsec_not_a_real_secret",
          },
        },
      }),
    ],
    test: {
      // Creates the auth tables in the test database before each test file.
      setupFiles: ["./test/apply-migrations.ts"],
      // The first request in each test file waits while Better Auth, a large
      // library, is loaded into workerd: 13 to 18 seconds on a typical laptop.
      // And every query is a round trip to the test branch's region, a few
      // hundred milliseconds from far away, with several test files running at
      // once. So allow a minute per test, and two for a file's setup.
      testTimeout: 60_000,
      hookTimeout: 120_000,
    },
  };
});

/** Your dev branch's connection string for `npm run dev`, from .env, if there is one. */
function devHyperdriveUrl(): string | undefined {
  const name = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=";
  try {
    const line = readFileSync(".env", "utf8")
      .split(/\r?\n/)
      .find((l) => l.startsWith(name));
    return line?.slice(name.length).replace(/^"|"$/g, "");
  } catch {
    return undefined;
  }
}
