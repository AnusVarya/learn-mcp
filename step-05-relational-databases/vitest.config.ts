import { readFileSync } from "node:fs";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Run the tests inside workerd, the same runtime as production, using the
// Worker's own entry point and compatibility settings from wrangler.jsonc.
export default defineConfig(async () => {
  // The Postgres database for this run, from scripts/test.ts (npm test), which
  // creates it and applies the migrations. Running Vitest directly would test
  // against whatever DATABASE_URL .dev.vars names, so refuse.
  const testDatabaseUrl = process.env.TEST_DATABASE_URL;
  if (!testDatabaseUrl) {
    throw new Error("Run the tests with `npm test`, which gives them a database of their own.");
  }
  if (testDatabaseUrl === devDatabaseUrl()) {
    throw new Error("TEST_DATABASE_URL is your dev DATABASE_URL. The tests need a database of their own.");
  }

  // The D1 migrations, read here in Node.js and handed to the tests as a
  // binding, because the tests run in workerd where they can't read files.
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Replaces the DATABASE_URL from .dev.vars, so the Worker under
            // test uses the run's own database. TEST_DATABASE_URL lets the
            // setup file check that the replacement took effect.
            DATABASE_URL: testDatabaseUrl,
            TEST_DATABASE_URL: testDatabaseUrl,
          },
        },
      }),
    ],
    test: {
      // Creates the auth tables in the test database before each test file,
      // and checks the Worker points at the run's Postgres database.
      setupFiles: ["./test/apply-migrations.ts"],
      // The first request in each test file waits while Better Auth, a large
      // library, is loaded into workerd: 13 to 18 seconds on a typical laptop.
      // The default 5-second limit failed those first tests even though they
      // pass, so allow 30 seconds. Later tests in a file still take milliseconds.
      testTimeout: 30_000,
    },
  };
});

/** DATABASE_URL from .dev.vars, if there is one. */
function devDatabaseUrl(): string | undefined {
  try {
    const line = readFileSync(".dev.vars", "utf8")
      .split(/\r?\n/)
      .find((l) => l.startsWith("DATABASE_URL="));
    return line?.slice("DATABASE_URL=".length).replace(/^"|"$/g, "");
  } catch {
    return undefined;
  }
}
