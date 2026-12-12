import { Client } from "pg";
import { isDatabaseBinding, MIGRATION_URL_VARIABLES, SHARED_DATABASE } from "../src/tenant/databases.ts";
import { describeTarget } from "./migrations.ts";
import { copyDemoCompany } from "./seed-demo.ts";

// npm run db:seed -- <your company's org ID>
// npm run db:seed -- <org ID> HYPERDRIVE_ENTERPRISE   (a dedicated company)
//
// Copies the demo company's sample sales into your company, so your
// signed-in account sees data. Find your company's ID in the step 7 auth
// database (D1), after signing in to this step's server once:
//   npx wrangler d1 execute learn-mcp-step-10-auth --local  --command "SELECT id, name FROM organization"
//   npx wrangler d1 execute learn-mcp-step-10-auth --remote --command "SELECT id, name FROM organization"
// (--local for `npm run dev`, --remote for the deployed server: they are
// different databases, so your company has a different ID in each.)
//
// The target is MIGRATE_DATABASE_URL from .env: your dev branch for
// `npm run dev`, the step-10 branch for the deployed server. Running it twice
// is harmless: rows that are already there are skipped.
//
// From step 7, a dedicated company's data lives in its own database: name
// that database's binding after the org ID, and the copy goes to the owner
// connection string .env has for it (src/tenant/databases.ts). Seed it there
// before placing the company on that tier (npm run tenant:place).

const orgId = process.argv[2];
const database = process.argv[3] ?? SHARED_DATABASE;
if (!isDatabaseBinding(database)) {
  console.error(`Unknown database '${database}'. Use one of the bindings in src/tenant/databases.ts.`);
  process.exit(1);
}
const variable = MIGRATION_URL_VARIABLES[database];
const connectionString = process.env[variable];
if (!orgId || !connectionString) {
  console.error(`Usage: npm run db:seed -- <orgId> [${database}], with ${variable} set in .env.`);
  process.exit(1);
}

const client = new Client({ connectionString });
client.on("error", (error) => console.error(`Postgres connection error: ${error.message}`));
console.log(`Copying the demo company's data into '${orgId}' on ${describeTarget(connectionString)}`);
try {
  // Inside the try, so a wrong password or host prints one clear line.
  await client.connect();
  await client.query("BEGIN");
  const counts = await copyDemoCompany(client, orgId);
  await client.query("COMMIT");
  console.table(counts);
  console.log(Object.values(counts).every((n) => n === 0) ? "Nothing new: the data was already there." : "Done.");
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await client.end();
}
