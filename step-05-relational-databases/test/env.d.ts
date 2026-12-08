import type { D1Migration } from "cloudflare:test";

// Bindings that exist only in the tests, set in vitest.config.ts.
declare global {
  namespace Cloudflare {
    interface Env {
      /** The D1 migrations, for apply-migrations.ts. */
      TEST_MIGRATIONS: D1Migration[];
      /** This run's Postgres database, to check DATABASE_URL points at it. */
      TEST_DATABASE_URL: string;
    }
  }
}
