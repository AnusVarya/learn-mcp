import { Client } from "pg";
import { describeTarget } from "./migrations.ts";
import { SAMPLES, seedCompany } from "./sample-data.ts";

// npm run seed -- <orgId> [<orgId>]
//
// Fills one or two of your companies with sample products, suppliers, stock
// and purchase orders: the first sample goes into the first ID, the second into
// the second. Company IDs are in D1 (NOTES.md says how to read them). A company
// that already has products is left as it is.

const connectionString = process.env.MIGRATE_DATABASE_URL;
const companies = process.argv.slice(2);
if (!connectionString || companies.length === 0 || companies.length > SAMPLES.length) {
  console.error("Usage: npm run seed -- <orgId> [<orgId>], with MIGRATE_DATABASE_URL set in .env.");
  process.exit(1);
}

const client = new Client({ connectionString });
client.on("error", (error) => console.error(`Postgres connection error: ${error.message}`));
console.log(`Seeding ${describeTarget(connectionString)}`);
try {
  await client.connect();
  for (const [index, orgId] of companies.entries()) {
    await client.query("BEGIN");
    const seeded = await seedCompany(client, orgId, SAMPLES[index]!);
    await client.query("COMMIT");
    console.log(seeded ? `${orgId}: sample ${index + 1} added.` : `${orgId}: already has products, left as it is.`);
  }
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
