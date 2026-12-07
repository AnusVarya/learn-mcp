import type { D1Migration } from "cloudflare:test";

// The migrations vitest.config.ts reads from migrations/ and passes to the
// tests as a binding, for apply-migrations.ts.
declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
