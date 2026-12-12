import { DATABASE_BINDINGS, MIGRATION_URL_VARIABLES } from "../src/tenant/databases.ts";
import { describeTarget, migrate } from "./migrations.ts";

// npm run db:migrate:all      applies the pending migrations to every tenant database
// npm run db:status:all       lists what each one has pending, applying nothing
//
// Every tenant database runs the same numbered files in db/migrations/: the
// shared database and each dedicated one (TENANCY.md). They must never drift
// apart, because the same tool code runs against all of them.
//
// Each database's *owner* connection string (direct, no "-pooler") comes from
// .env (git-ignored), under the variable src/tenant/databases.ts names for it:
//   MIGRATE_DATABASE_URL                          HYPERDRIVE (shared)
//   MIGRATE_DATABASE_URL_HYPERDRIVE_ENTERPRISE    HYPERDRIVE_ENTERPRISE
// Point them all at the same Neon branch: step-10-dev normally, step-10 only
// when you mean to.
//
// The rules:
// - Every database must be listed. A missing one is an error, not a skip: a
//   skipped database is exactly how two databases drift apart.
// - One at a time, in the order above, with a line per database.
// - Stop at the first failure, and say which databases were already done.
//   Each file runs in its own transaction, so a failed database keeps only
//   the files before the one that failed (scripts/migrations.ts).

const statusOnly = process.argv.includes("--status");

const targets = DATABASE_BINDINGS.map((binding) => ({
  binding,
  variable: MIGRATION_URL_VARIABLES[binding],
  url: process.env[MIGRATION_URL_VARIABLES[binding]],
}));

const missing = targets.filter((t) => !t.url);
if (missing.length > 0) {
  console.error(
    `Set ${missing.map((t) => t.variable).join(" and ")} in .env to the owner's direct connection string ` +
      "for each tenant database (see .env.example). Every database must be migrated together.",
  );
  process.exit(1);
}

const done: string[] = [];
for (const { binding, url } of targets) {
  const where = describeTarget(url!);
  console.log(`\n${binding} (${where})`);
  try {
    const result = await migrate(url!, { statusOnly, log: (line) => console.log(`  ${line}`) });
    if (statusOnly) {
      console.log(result.pending.length === 0 ? "  Up to date." : `  Pending: ${result.pending.join(", ")}`);
    } else {
      console.log(result.applied.length === 0 ? "  Up to date: nothing to apply." : `  Applied ${result.applied.length} migration(s).`);
    }
    done.push(binding);
  } catch (error) {
    console.error(`  ${(error as Error).message}`);
    console.error(
      `\nStopped at ${binding}. ${done.length > 0 ? `Already done: ${done.join(", ")}.` : "No database was changed before it."} ` +
        "Fix the problem and run the same command again: applied files are skipped.",
    );
    process.exit(1);
  }
}
console.log(`\n${statusOnly ? "Checked" : "Migrated"} all ${done.length} tenant database(s).`);
