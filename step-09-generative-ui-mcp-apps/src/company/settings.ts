import { env } from "cloudflare:workers";
import * as z from "zod";
import { type Db, forTenant } from "../db/client";
import { logSafely } from "../db/safe-error";
import type { TenantContext } from "../tenant/context";
import { tenantKey } from "../tenant/keys";

// Each company's settings (book lesson 19.11): stored in Neon (migration
// 0010), in the company's own database whatever its tier, and cached in
// Workers KV under org:<orgId>:settings.
//
// Why a cache: settings are read far more often than they change, and every
// later tool that needs the currency or the threshold would otherwise pay a
// Postgres round trip. Why KV: small, read-mostly, and fine to be briefly
// stale (AGENTS.md).
//
// The cache rules:
//   - The key comes from tenantKey(ctx, "settings"), so one company's entry
//     can never be read as another's.
//   - Neon is the source of truth. An update writes Neon first, then deletes
//     the cache entry, and the next read fills it again from Neon.
//   - KV is eventually consistent: another Cloudflare location may still serve
//     its cached copy for up to about 60 seconds after the delete, and the
//     entry expires after CACHE_SECONDS anyway. Settings tolerate that; a
//     permission must never be cached like this.
//   - A missing row is never cached, so the first update shows at once.
//   - Whatever comes out of the cache is checked against the schema, and
//     anything that doesn't fit is treated as a miss.

const CACHE_SECONDS = 300;

export const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;

export const CompanySettings = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/).describe("ISO 4217 currency code, such as PKR or USD."),
  fiscal_year_start_month: z.number().int().min(1).max(12).describe("1 = January ... 12 = December."),
  sales_threshold: z.number().min(0).describe("Order total, in the company's currency, at or above which an order counts as large."),
  updated_at: z.string().describe("When they were last changed (ISO 8601)."),
});
export type CompanySettings = z.infer<typeof CompanySettings>;

/** The fields an admin may change. */
export type SettingsChange = Partial<Pick<CompanySettings, "currency" | "fiscal_year_start_month" | "sales_threshold">>;

const SELECT_SETTINGS = `
  SELECT currency, fiscal_year_start_month::int AS fiscal_year_start_month,
         sales_threshold::float8 AS sales_threshold,
         to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
  FROM public.tenant_settings WHERE org_id = $1`;

async function readFromDatabase(db: Db, orgId: string): Promise<CompanySettings | null> {
  const { rows } = await db.query(SELECT_SETTINGS, [orgId]);
  return rows.length === 0 ? null : CompanySettings.parse(rows[0]);
}

/** The company's settings, or null if an admin hasn't set them yet. */
export async function getCompanySettings(ctx: TenantContext): Promise<CompanySettings | null> {
  const key = tenantKey(ctx, "settings");
  try {
    const cached = CompanySettings.safeParse(await env.CONFIG.get(key, "json"));
    if (cached.success) return cached.data;
  } catch (error) {
    // A cache that can't be read is a slow path, not a failure.
    logSafely("Couldn't read the settings cache", error);
  }

  const settings = await forTenant(ctx, (db) => readFromDatabase(db, ctx.orgId));
  if (settings) {
    await env.CONFIG.put(key, JSON.stringify(settings), { expirationTtl: CACHE_SECONDS }).catch((error: unknown) => {
      logSafely("Couldn't write the settings cache", error);
    });
  }
  return settings;
}

export class SettingsIncomplete extends Error {
  readonly missing: string[];
  constructor(missing: string[]) {
    super(`These settings aren't set yet, so they're needed the first time: ${missing.join(", ")}.`);
    this.missing = missing;
  }
}

/**
 * Creates or changes the company's settings (the caller checks the role) and
 * clears the cache. The first time, every field is needed: there's no
 * default to fill a gap with.
 */
export async function updateCompanySettings(ctx: TenantContext, change: SettingsChange): Promise<CompanySettings> {
  const settings = await forTenant(
    ctx,
    async (db) => {
      const current = await readFromDatabase(db, ctx.orgId);
      const next = {
        currency: change.currency ?? current?.currency,
        fiscal_year_start_month: change.fiscal_year_start_month ?? current?.fiscal_year_start_month,
        sales_threshold: change.sales_threshold ?? current?.sales_threshold,
      };
      const missing = Object.entries(next)
        .filter(([, value]) => value === undefined)
        .map(([name]) => name);
      if (missing.length > 0) throw new SettingsIncomplete(missing);

      await db.query(
        `INSERT INTO public.tenant_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id) DO UPDATE SET
           currency = EXCLUDED.currency,
           fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
           sales_threshold = EXCLUDED.sales_threshold,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()`,
        [ctx.orgId, next.currency, next.fiscal_year_start_month, next.sales_threshold, ctx.userId],
      );
      return (await readFromDatabase(db, ctx.orgId))!;
    },
    { write: true },
  );
  // After the commit: from here on the cache can only be filled with the new
  // values. If the delete fails, the old entry still expires within
  // CACHE_SECONDS; the change itself is already saved, so don't report failure.
  await env.CONFIG.delete(tenantKey(ctx, "settings")).catch((error: unknown) => {
    logSafely("Couldn't clear the settings cache", error);
  });
  return settings;
}
