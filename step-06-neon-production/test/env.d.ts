import type { D1Migration } from "cloudflare:test";

// Bindings that exist only in the tests, set in vitest.config.ts.
declare global {
  namespace Cloudflare {
    interface Env {
      /** The D1 migrations, for apply-migrations.ts. */
      TEST_MIGRATIONS: D1Migration[];
      /** This run's Postgres database as the owner role, for tests that plant rows or check roles. */
      TEST_OWNER_DATABASE_URL: string;
      /** This run's Postgres database as stockroom_app, the role HYPERDRIVE connects as. */
      TEST_CONNECTOR_DATABASE_URL: string;
    }
  }
}
