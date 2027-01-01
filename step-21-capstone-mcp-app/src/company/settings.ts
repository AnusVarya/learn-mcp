import * as z from "zod";
import { type Db, forTenant } from "../db/client";
import type { TenantContext } from "../tenant/context";

// Each company's settings (db/migrations/0002), one row per company, read and
// written inside that company's transaction. A company that hasn't set them
// gets null: there's no default to fill the gap with.

/** A time zone name this runtime knows, such as Asia/Karachi. */
export function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export const CompanySettings = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/).describe("ISO 4217 currency code, such as PKR or USD."),
  time_zone: z.string().describe("IANA time zone, such as Asia/Karachi."),
  updated_at: z.string().describe("When they were last changed (ISO 8601)."),
});
export type CompanySettings = z.infer<typeof CompanySettings>;

/** The fields a manager may change. */
export type SettingsChange = Partial<Pick<CompanySettings, "currency" | "time_zone">>;

const SELECT_SETTINGS = `
  SELECT currency, time_zone,
         to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
  FROM public.company_settings WHERE org_id = $1`;

async function readFromDatabase(db: Db, orgId: string): Promise<CompanySettings | null> {
  const { rows } = await db.query(SELECT_SETTINGS, [orgId]);
  return rows.length === 0 ? null : CompanySettings.parse(rows[0]);
}

/** The company's settings, or null if a manager hasn't set them yet. */
export function getCompanySettings(ctx: Pick<TenantContext, "orgId">): Promise<CompanySettings | null> {
  return forTenant(ctx, (db) => readFromDatabase(db, ctx.orgId));
}

export class SettingsIncomplete extends Error {
  readonly missing: string[];
  constructor(missing: string[]) {
    super(`These settings aren't set yet, so they're needed the first time: ${missing.join(", ")}.`);
    this.missing = missing;
  }
}

/** Creates or changes the company's settings (the caller checks the role). The first time, both are needed. */
export function updateCompanySettings(ctx: TenantContext, change: SettingsChange): Promise<CompanySettings> {
  return forTenant(
    ctx,
    async (db) => {
      const current = await readFromDatabase(db, ctx.orgId);
      const next = {
        currency: change.currency ?? current?.currency,
        time_zone: change.time_zone ?? current?.time_zone,
      };
      const missing = Object.entries(next)
        .filter(([, value]) => value === undefined)
        .map(([name]) => name);
      if (missing.length > 0) throw new SettingsIncomplete(missing);

      await db.query(
        `INSERT INTO public.company_settings (org_id, currency, time_zone, updated_by)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id) DO UPDATE SET
           currency = EXCLUDED.currency,
           time_zone = EXCLUDED.time_zone,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()`,
        [ctx.orgId, next.currency, next.time_zone, ctx.userId],
      );
      return (await readFromDatabase(db, ctx.orgId))!;
    },
    { write: true },
  );
}
