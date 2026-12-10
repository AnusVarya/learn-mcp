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
      /** This run's dedicated (enterprise-tier) database as the owner role. */
      TEST_ENTERPRISE_OWNER_DATABASE_URL: string;
      /** This run's dedicated database as stockroom_app, without the Worker's code. */
      TEST_ENTERPRISE_CONNECTOR_DATABASE_URL: string;
    }
  }
}
