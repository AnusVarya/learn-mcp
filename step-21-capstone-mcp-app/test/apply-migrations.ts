import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Runs before each test file.

// Creates the Better Auth tables (migrations/) in the test's D1 database,
// which starts empty. Already-applied migrations are skipped, so running it
// again is harmless.
await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);

// That the Worker reaches this run's own Postgres database, as the connector
// role, is checked in test/db.test.ts, through the Worker's own client.
