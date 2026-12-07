import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Run the tests inside workerd, the same runtime as production, using the
// Worker's own entry point and compatibility settings from wrangler.jsonc.
export default defineConfig(async () => {
  // The D1 migrations, read here in Node.js and handed to the tests as a
  // binding, because the tests run in workerd where they can't read files.
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: { bindings: { TEST_MIGRATIONS: migrations } },
      }),
    ],
    test: {
      // Creates the auth tables in the test database before each test file.
      setupFiles: ["./test/apply-migrations.ts"],
      // The first request in each test file waits while Better Auth, a large
      // library, is loaded into workerd: 13 to 18 seconds on a typical laptop.
      // The default 5-second limit failed those first tests even though they
      // pass, so allow 30 seconds. Later tests in a file still take milliseconds.
      testTimeout: 30_000,
    },
  };
});
