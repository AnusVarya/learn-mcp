import { Client } from "pg";
import { CONNECTOR_ROLE, setConnectorPassword, withCredentials } from "./connector-role.ts";
import { describeTarget } from "./migrations.ts";

// npm run db:connector-password
//
// Sets the password of the connector role (stockroom_app) on the branch that
// MIGRATE_DATABASE_URL in .env names, connected as the owner role. Run it once
// per branch, after `npm run db:migrate` has created the role there:
//   - on your dev branch, with the password you then put in
//     CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE (npm run dev);
//   - on your production branch, with a different password, which only the Hyperdrive
//     config keeps (wrangler hyperdrive create).
// Running it again with a new password changes it, which is also how you
// rotate it. Make one with, for example:
//   node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
//
// It also reports whether your owner role can skip row-level security, so you
// know why the Worker must never connect as it.

const connectionString = process.env.MIGRATE_DATABASE_URL;
const password = process.env.CONNECTOR_PASSWORD;
if (!connectionString || !password) {
  console.error("Set MIGRATE_DATABASE_URL and CONNECTOR_PASSWORD in .env (see .env.example).");
  process.exit(1);
}

const client = new Client({ connectionString });
client.on("error", (error) => console.error(`Postgres connection error: ${error.message}`));
console.log(`Setting the ${CONNECTOR_ROLE} password on ${describeTarget(connectionString)}`);
try {
  await client.connect();
  await setConnectorPassword(client, password);

  const { rows } = await client.query<{ owner: string; bypass: boolean; superuser: boolean }>(
    "SELECT rolname AS owner, rolbypassrls AS bypass, rolsuper AS superuser FROM pg_roles WHERE rolname = current_user",
  );
  const owner = rows[0];
  console.log("Done.");
  console.log(
    `Your owner role, ${owner?.owner}, ${owner?.bypass || owner?.superuser ? "CAN" : "can't"} skip row-level ` +
      "security. That's fine for migrations and seeding; the Worker connects only as " +
      `${CONNECTOR_ROLE}.`,
  );
  // The password is never printed; this shows where to put it.
  console.log(
    `Connector connection string (direct, no -pooler): ${withCredentials(connectionString, CONNECTOR_ROLE, "PASSWORD")
      .replace(/sslmode=[a-z-]+/, "sslmode=require")}`,
  );
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
