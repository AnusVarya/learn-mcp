import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Runs before each test file.

// Creates the Better Auth tables (migrations/) in the test's D1 database,
// which starts empty. Already-applied migrations are skipped, so running it
// again is harmless.
await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);

// The Worker must query this run's own Postgres database (created and
// migrated by scripts/test.ts), never the dev branch named in .dev.vars.
if (env.DATABASE_URL !== env.TEST_DATABASE_URL) {
  throw new Error("The Worker's DATABASE_URL isn't the test run's database. Run the tests with `npm test`.");
}
