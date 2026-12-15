// The business databases this Worker may reach, by Hyperdrive binding name.
//
// This list is the allowlist the tenant router checks. A company's `tenants`
// row names one of these, and anything else is refused: the router never
// looks up env[<name from the database>], so a bad or tampered row can't
// point a company at a binding nobody meant for business data.
//
// To add a dedicated database: create its Neon database and its Hyperdrive
// config (caching off), add the binding to wrangler.jsonc, add its name here
// with the .env variable that holds its owner connection string for
// migrations, and add it to the switch in src/db/client.ts.
//
// No imports: scripts/ (Node.js) reads this file too.

export const DATABASE_BINDINGS = ["HYPERDRIVE", "HYPERDRIVE_ENTERPRISE"] as const;
export type DatabaseBinding = (typeof DATABASE_BINDINGS)[number];

/** The shared database: every shared-tier company, and the `tenants` catalog itself. */
export const SHARED_DATABASE: DatabaseBinding = "HYPERDRIVE";

export function isDatabaseBinding(value: unknown): value is DatabaseBinding {
  return typeof value === "string" && (DATABASE_BINDINGS as readonly string[]).includes(value);
}

/**
 * The .env variable with each database's *owner* connection string (direct,
 * no "-pooler"), for `npm run db:migrate:all`. Only migration scripts use
 * these; the Worker reaches every database through Hyperdrive.
 */
export const MIGRATION_URL_VARIABLES: Record<DatabaseBinding, string> = {
  HYPERDRIVE: "MIGRATE_DATABASE_URL",
  HYPERDRIVE_ENTERPRISE: "MIGRATE_DATABASE_URL_HYPERDRIVE_ENTERPRISE",
};
