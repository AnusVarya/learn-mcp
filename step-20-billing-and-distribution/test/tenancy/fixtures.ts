import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { copyDemoCompany } from "../../scripts/seed-demo";
import { getAuth } from "../../src/auth/auth";
import type { TenantContext } from "../../src/tenant/context";
import { tenantKey } from "../../src/tenant/keys";
import { tenant } from "../helpers";
import { asOwnerFor } from "../pg";

// The two companies the cross-tenant suite (test/tenancy/) attacks between,
// built the way real customers' are:
//
//   A, "Alpha", on the shared tier: its admin signed up (so Alpha is their
//      personal company), and its sales are in the shared database.
//   B, "Bravo", on the dedicated tier: likewise signed up, plus a second
//      member, with its sales only in the dedicated database
//      (stockroom_enterprise), its own tenants row, its own settings, and its
//      settings already cached in KV.
//
// Each company also has a customer and an order no one else has, and every
// name carries this run's ID, so anything of B's that reaches A is easy to
// spot in a tool's text or structured result (and the other way round).

export const PASSWORD = "a long test password";

export type Company = {
  orgId: string;
  name: string;
  admin: { id: string; email: string; cookie: string };
  /** The admin's tenant context, as resolveTenant would build it. */
  ctx: TenantContext;
  /** A customer and order only this company has. */
  only: { customer: string; email: string; orderId: string; customerId: string };
  currency: string;
  /** A product term and a sign-off step only this company's playbook has (step 10). */
  playbook: { term: string; step: string };
};

export type Tenants = {
  a: Company;
  b: Company & { member: { id: string; email: string } };
  /** Strings that must never appear in anything company A is shown. */
  bMarkers: string[];
  /** Strings that must never appear in anything company B is shown. */
  aMarkers: string[];
};

/** Signs up through Better Auth (creating their personal company) and signs in. */
export async function signUp(email: string, name: string): Promise<{ id: string; email: string; cookie: string; orgId: string }> {
  await getAuth().api.signUpEmail({ body: { name, email, password: PASSWORD } });
  return signIn(email);
}

export async function signIn(email: string): Promise<{ id: string; email: string; cookie: string; orgId: string }> {
  const response = await getAuth().api.signInEmail({ body: { email, password: PASSWORD }, asResponse: true });
  const cookie = response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const row = await env.AUTH_DB.prepare(
    `select u."id", m."organizationId" from "user" u join "member" m on m."userId" = u."id" and m."role" = 'admin' where u."email" = ?`,
  )
    .bind(email)
    .first<{ id: string; organizationId: string }>();
  return { id: row!.id, email, cookie, orgId: row!.organizationId };
}

/** A customer with one order of one line, for the company the owner connection is set to. */
async function addOnlyCustomer(db: Client, orgId: string, only: Omit<Company["only"], "customerId">): Promise<string> {
  const { rows } = await db.query<{ customer_id: string }>(
    "INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Gwadar') RETURNING customer_id::text",
    [orgId, only.customer, only.email],
  );
  const customerId = rows[0]!.customer_id;
  await db.query("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, '2026-11-25')", [orgId, only.orderId, customerId]);
  await db.query(
    `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, $2, product_id, 4, list_price FROM products WHERE org_id = $1 AND name = 'Saffron 1g'`,
    [orgId, only.orderId],
  );
  return customerId;
}

const settingsSql = `INSERT INTO public.tenant_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
                     VALUES ($1, $2, 7, 100000, 'fixture')`;

// Step 10: each company's playbook, the data its company-playbook skill is
// built from, with a line only that company has.
const playbookSql = `INSERT INTO public.tenant_playbook (org_id, monthly_revenue_target, product_terms, sign_off_steps, updated_by)
                     VALUES ($1, 1000000, ARRAY[$2::text], ARRAY[$3::text], 'fixture')`;

export async function twoTenants(label: string): Promise<Tenants> {
  const id = crypto.randomUUID().slice(0, 8);
  const alpha = await signUp(`${label}-alpha-${id}@alpha.test`, "Alpha Admin");
  const bravo = await signUp(`${label}-bravo-${id}@bravo.test`, "Bravo Admin");
  const aName = `Alpha Shared ${id}`;
  const bName = `Bravo Dedicated ${id}`;

  // Name the companies, and give Bravo a second member.
  const memberEmail = `${label}-bravo-member-${id}@bravo.test`;
  const now = new Date().toISOString();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(`update "organization" set "name" = ? where "id" = ?`).bind(aName, alpha.orgId),
    env.AUTH_DB.prepare(`update "organization" set "name" = ? where "id" = ?`).bind(bName, bravo.orgId),
    env.AUTH_DB.prepare(
      `insert into "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") values (?, 'Bravo Member', ?, 0, ?, ?)`,
    ).bind(`bravo-member-${id}`, memberEmail, now, now),
    env.AUTH_DB.prepare(`insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, 'member', ?)`).bind(
      `m-bravo-member-${id}`,
      bravo.orgId,
      `bravo-member-${id}`,
      now,
    ),
  ]);

  const aOnly = { customer: `Alpha Only ${id}`, email: `alpha-only-${id}@shop.pk`, orderId: "SO-40001" };
  const bOnly = { customer: `Bravo Only ${id}`, email: `bravo-only-${id}@shop.pk`, orderId: "SO-50001" };
  const aPlaybook = { term: `Alpha playbook term ${id}`, step: `Alpha sign-off ${id}` };
  const bPlaybook = { term: `Bravo playbook term ${id}`, step: `Bravo sign-off ${id}` };

  // Sales: A's in the shared database, B's only in the dedicated one.
  await Promise.all([
    asOwnerFor(alpha.orgId, (db) => copyDemoCompany(db, alpha.orgId)),
    asOwnerFor(bravo.orgId, (db) => copyDemoCompany(db, bravo.orgId), "enterprise"),
  ]);
  const [aCustomerId, bCustomerId] = await Promise.all([
    asOwnerFor(alpha.orgId, async (db) => {
      const customerId = await addOnlyCustomer(db, alpha.orgId, aOnly);
      await db.query(settingsSql, [alpha.orgId, "PKR"]);
      await db.query(playbookSql, [alpha.orgId, aPlaybook.term, aPlaybook.step]);
      return customerId;
    }),
    asOwnerFor(
      bravo.orgId,
      async (db) => {
        const customerId = await addOnlyCustomer(db, bravo.orgId, bOnly);
        await db.query(settingsSql, [bravo.orgId, "AED"]);
        await db.query(playbookSql, [bravo.orgId, bPlaybook.term, bPlaybook.step]);
        return customerId;
      },
      "enterprise",
    ),
    // B's placement, in the shared database's catalog.
    asOwnerFor(bravo.orgId, (db) =>
      db.query("INSERT INTO public.tenants (org_id, tier, database_binding, reason) VALUES ($1, 'dedicated', 'HYPERDRIVE_ENTERPRISE', 'Cross-tenant suite')", [
        bravo.orgId,
      ]),
    ),
  ]);

  // B's settings, already cached, as they would be after B's staff read them.
  await env.CONFIG.put(
    tenantKey({ orgId: bravo.orgId }, "settings"),
    JSON.stringify({ currency: "AED", fiscal_year_start_month: 7, sales_threshold: 100000, updated_at: now }),
  );

  const a: Company = {
    orgId: alpha.orgId,
    name: aName,
    admin: alpha,
    ctx: tenant(alpha.id, alpha.orgId, "admin"),
    only: { ...aOnly, customerId: aCustomerId },
    currency: "PKR",
    playbook: aPlaybook,
  };
  const b = {
    orgId: bravo.orgId,
    name: bName,
    admin: bravo,
    ctx: tenant(bravo.id, bravo.orgId, "admin", "dedicated"),
    only: { ...bOnly, customerId: bCustomerId },
    currency: "AED",
    playbook: bPlaybook,
    member: { id: `bravo-member-${id}`, email: memberEmail },
  };
  return {
    a,
    b,
    // Currencies are checked field by field instead: a three-letter code like
    // "AED" could turn up by chance inside a base64 cursor.
    bMarkers: [b.orgId, b.name, b.only.customer, b.only.email, b.only.orderId, b.admin.email, b.member.email, b.playbook.term, b.playbook.step],
    aMarkers: [a.orgId, a.name, a.only.customer, a.only.email, a.only.orderId, a.admin.email, a.playbook.term, a.playbook.step],
  };
}

/** Everything a tool call returned, as one string to search. */
export function everything(result: unknown): string {
  return JSON.stringify(result);
}

/** The markers found in `text`, after removing strings the caller typed in themselves (echoes). */
export function leaked(text: string, markers: string[], echoes: string[] = []): string[] {
  let cleaned = text;
  for (const echo of echoes) cleaned = cleaned.split(echo).join("");
  return markers.filter((marker) => cleaned.includes(marker));
}
