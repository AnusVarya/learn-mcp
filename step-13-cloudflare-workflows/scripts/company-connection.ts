import { Client } from "pg";
import { isDatabaseBinding, MIGRATION_URL_VARIABLES, SHARED_DATABASE } from "../src/tenant/databases.ts";
import { setTenant } from "./seed-demo.ts";

// How the measuring scripts (npm run eval:retrieval, npm run search:explain)
// reach a company's data the way the Worker does: as stockroom_app, through
// the connection strings `npm run dev` uses (.env,
// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<binding>), in a read-only
// transaction with the company set, in the database the tenants catalog
// names for it.

export const connectorVariable = (binding: string) => `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`;

export type CompanyConnection = {
  binding: string;
  /** stockroom_app, as the Worker connects. */
  connectorUrl: string;
  /** The owner, from MIGRATE_DATABASE_URL...; for catalog-wide reads such as sizes. */
  ownerUrl: string | undefined;
};

/** Runs `work` as one company in a read-only transaction that is always rolled back. */
export async function readOnlyAs<T>(connectionString: string, orgId: string | null, work: (db: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN READ ONLY");
    if (orgId) await setTenant(client, orgId);
    return await work(client);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end().catch(() => {});
  }
}

/** Where a company's data lives: its tenants row, read as the connector, as the tenant router does. */
export async function companyConnection(orgId: string): Promise<CompanyConnection> {
  const shared = process.env[connectorVariable(SHARED_DATABASE)];
  if (!shared) throw new Error(`Set ${connectorVariable(SHARED_DATABASE)} in .env (the one npm run dev uses).`);
  const binding = await readOnlyAs(shared, orgId, async (db) => {
    const { rows } = await db.query<{ database_binding: string }>(
      "SELECT database_binding FROM public.tenants WHERE org_id = $1",
      [orgId],
    );
    return rows[0]?.database_binding ?? SHARED_DATABASE;
  });
  if (!isDatabaseBinding(binding)) throw new Error(`The tenants row for ${orgId} names an unknown database: ${binding}.`);
  const connectorUrl = process.env[connectorVariable(binding)];
  if (!connectorUrl) throw new Error(`'${orgId}' lives in ${binding}: set ${connectorVariable(binding)} in .env.`);
  return { binding, connectorUrl, ownerUrl: process.env[MIGRATION_URL_VARIABLES[binding]] };
}
