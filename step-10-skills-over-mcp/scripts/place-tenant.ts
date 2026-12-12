import { Client } from "pg";
import { isDatabaseBinding, SHARED_DATABASE } from "../src/tenant/databases.ts";
import { describeTarget } from "./migrations.ts";
import { setTenant } from "./seed-demo.ts";

// npm run tenant:place -- <orgId> shared
// npm run tenant:place -- <orgId> dedicated <BINDING> "<reason from the contract>"
//
// Writes a company's row in the tenants catalog (migration 0009), in the
// shared database named by MIGRATE_DATABASE_URL, as the owner. It's an
// operator's job, not a tool: the model can never move a company.
//
// It records where the router sends the company's queries. It does NOT move
// any data: before placing a company on `dedicated`, load its data into the
// dedicated database (npm run db:seed with that database's owner string, for
// the sample data). A company placed there with no data sees an empty
// database, never another company's data.
//
// Find a company's org ID in D1:
//   npx wrangler d1 execute learn-mcp-step-10-auth --remote --command "SELECT id, name FROM organization"

const [orgId, tier, binding, reason] = process.argv.slice(2);
const connectionString = process.env.MIGRATE_DATABASE_URL;

function usage(message: string): never {
  console.error(`${message}\nUsage: npm run tenant:place -- <orgId> shared\n       npm run tenant:place -- <orgId> dedicated <BINDING> "<reason>"`);
  process.exit(1);
}

if (!connectionString) usage("Set MIGRATE_DATABASE_URL in .env to the shared database's owner connection string.");
if (!orgId) usage("Give the company's org ID.");
if (tier !== "shared" && tier !== "dedicated") usage("The tier must be shared or dedicated.");
const database = tier === "shared" ? SHARED_DATABASE : binding;
if (tier === "dedicated") {
  if (!isDatabaseBinding(database) || database === SHARED_DATABASE) usage("Name a dedicated database binding from src/tenant/databases.ts, such as HYPERDRIVE_ENTERPRISE.");
  if (!reason?.trim()) usage("A dedicated company needs the reason from its contract (TENANCY.md).");
}

const client = new Client({ connectionString });
client.on("error", () => {});
await client.connect();
try {
  await client.query("BEGIN");
  // Row-level security binds the owner too, so act as the company.
  await setTenant(client, orgId);
  await client.query(
    `INSERT INTO public.tenants (org_id, tier, database_binding, reason) VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier, database_binding = EXCLUDED.database_binding, reason = EXCLUDED.reason`,
    [orgId, tier, database, tier === "dedicated" ? reason!.trim() : null],
  );
  await client.query("COMMIT");
  console.log(`${orgId} is now ${tier}, in ${database} (catalog in ${describeTarget(connectionString)}).`);
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
