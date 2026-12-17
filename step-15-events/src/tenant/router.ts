import * as z from "zod";
import { forTenant } from "../db/client";
import type { Tier } from "./context";
import { type DatabaseBinding, isDatabaseBinding, SHARED_DATABASE } from "./databases";

// The tenant router (TENANCY.md): the one place that decides which database a
// company's data lives in. It reads the company's row in the `tenants`
// catalog (migration 0009), in the shared database, inside a transaction set
// to that company, so row-level security lets it see that row and no other.
//
//   - No row: the shared tier, in the shared database. Dedicated is always an
//     explicit, written-down choice, never something a missing row implies.
//   - shared:    HYPERDRIVE, the shared tables with row-level security.
//   - dedicated: the company's own database, by its Hyperdrive binding name,
//                which must be on the allowlist in databases.ts.
//
// The result goes into the tenant context, and forTenant connects to it. Tools
// never read the tier or the database: they call forTenant(tenant, ...) and get
// the right connection, whichever tier the company is on.

export type Placement = { tier: Tier; database: DatabaseBinding };

const TenantRow = z.object({
  tier: z.enum(["shared", "dedicated"]),
  database_binding: z.string(),
});

/** Where a company's business data lives. Throws if its row is inconsistent. */
export async function lookupPlacement(orgId: string): Promise<Placement> {
  const rows = await forTenant({ orgId, database: SHARED_DATABASE }, async (db) => {
    const result = await db.query("SELECT tier, database_binding FROM public.tenants WHERE org_id = $1", [orgId]);
    return result.rows;
  });
  if (rows.length === 0) return { tier: "shared", database: SHARED_DATABASE };

  const row = TenantRow.parse(rows[0]);
  // Migration 0009's CHECK constraints already refuse these combinations; this
  // is the second guard, in case a row ever slips past them. Fail closed.
  if (!isDatabaseBinding(row.database_binding)) {
    throw new Error(`The tenants row names a database binding this Worker doesn't allow: ${row.database_binding}`);
  }
  if ((row.tier === "shared") !== (row.database_binding === SHARED_DATABASE)) {
    throw new Error(`The tenants row is inconsistent: tier ${row.tier} with database ${row.database_binding}.`);
  }
  return { tier: row.tier, database: row.database_binding };
}
