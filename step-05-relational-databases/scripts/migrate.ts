import { describeTarget, migrate } from "./migrations.ts";

// npm run db:migrate          applies the pending migrations
// npm run db:status           lists them without applying anything
//
// The target is MIGRATE_DATABASE_URL from .env (git-ignored): Neon's *direct*
// connection string for the branch to migrate, normally your dev branch.
// Change it to the step-05 branch only when you mean to migrate that one.

const statusOnly = process.argv.includes("--status");
const connectionString = process.env.MIGRATE_DATABASE_URL;
if (!connectionString) {
  console.error("Set MIGRATE_DATABASE_URL in .env to Neon's direct connection string (see .env.example).");
  process.exit(1);
}

console.log(`${statusOnly ? "Checking" : "Migrating"} ${describeTarget(connectionString)}`);
try {
  const result = await migrate(connectionString, { statusOnly });
  if (statusOnly) {
    console.log(result.pending.length === 0 ? "Up to date." : `Pending: ${result.pending.join(", ")}`);
  } else {
    console.log(result.applied.length === 0 ? "Up to date: nothing to apply." : `Applied ${result.applied.length} migration(s).`);
  }
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
