import type { Client } from "pg";

// The connector role made by db/migrations/0006_connector_role.sql: the only
// role the Worker connects as. Shared by the password script and the tests.
export const CONNECTOR_ROLE = "stockroom_app";

// Neon checks a password's strength, and a short one is easier to guess.
export const MIN_PASSWORD_LENGTH = 32;

/**
 * Sets the connector role's password, connected as the owner role.
 *
 * ALTER ROLE can't take the password as a $1 parameter (it's a utility
 * statement, not a query), so the value is quoted with pg's escapeLiteral,
 * which turns any quote in it into a harmless doubled one.
 */
export async function setConnectorPassword(owner: Client, password: string): Promise<void> {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`The connector password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  const { rows } = await owner.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [CONNECTOR_ROLE]);
  if (rows.length === 0) {
    throw new Error(`There is no ${CONNECTOR_ROLE} role on this branch yet. Run \`npm run db:migrate\` first.`);
  }
  await owner.query(`ALTER ROLE ${CONNECTOR_ROLE} PASSWORD ${owner.escapeLiteral(password)}`);
}

/** The same connection string, but logging in as `user` with `password`. */
export function withCredentials(connectionString: string, user: string, password: string): string {
  const url = new URL(connectionString);
  url.username = encodeURIComponent(user);
  url.password = encodeURIComponent(password);
  return url.toString();
}
