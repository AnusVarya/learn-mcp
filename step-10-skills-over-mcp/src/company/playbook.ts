import * as z from "zod";
import { type Db, forTenant } from "../db/client";
import type { TenantContext } from "../tenant/context";

// Each company's playbook (migration 0013): a monthly revenue target, product
// terms and sign-off steps, which src/skills/company-playbook.ts renders into
// the company-playbook skill for that company's users only.
//
// Read straight from Neon, not cached in KV like the settings: a client asks
// for the skill list once per connection or so, not on every tool call, and a
// cache would be one more place a company's text could be served stale after
// an admin changes it.

/** The most product terms and sign-off steps a playbook may have. */
export const PLAYBOOK_LIMITS = { productTerms: 10, signOffSteps: 8, lineLength: 200 } as const;

// Characters that would let a line become Markdown structure (a heading, a
// list, a code block, a link, emphasis, a table, HTML) once it's in the
// skill, plus every control character, newlines included. Admin text must
// stay one quoted line of plain words, so it can only ever be read as data.
const STRUCTURE = /[\u0000-\u001f\u007f`#*_~<>[\]{}|\\]/;

/** One line of admin-written playbook text: plain words, one line. */
export const PlaybookLine = z
  .string()
  .trim()
  .min(1, "A line can't be empty.")
  .max(PLAYBOOK_LIMITS.lineLength, `Keep each line to ${PLAYBOOK_LIMITS.lineLength} characters or fewer.`)
  .refine((line) => !STRUCTURE.test(line), {
    message: "Use plain words on one line: no line breaks, and none of ` # * _ ~ < > [ ] { } | \\.",
  })
  .refine((line) => !/^[-+=]{3,}$|^\s*[-+]\s|^\d+[.)]\s/.test(line), {
    message: "Don't start a line with a list marker or a rule (-, +, 1. or ---); the skill numbers the lines itself.",
  });

export const CompanyPlaybook = z.object({
  monthly_revenue_target: z
    .number()
    .nullable()
    .describe("Revenue the company aims for in a month, in its currency; null when not set."),
  product_terms: z.array(z.string()).describe("Terms that apply to the company's products, in order."),
  sign_off_steps: z.array(z.string()).describe("Who must sign off, and in what order, in the company's own words."),
  updated_at: z.string().describe("When it was last changed (ISO 8601)."),
});
export type CompanyPlaybook = z.infer<typeof CompanyPlaybook>;

/** What an admin may change. Each field given replaces the old value; null clears the target. */
export type PlaybookChange = Partial<Pick<CompanyPlaybook, "monthly_revenue_target" | "product_terms" | "sign_off_steps">>;

const SELECT_PLAYBOOK = `
  SELECT monthly_revenue_target::float8 AS monthly_revenue_target, product_terms, sign_off_steps,
         to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
  FROM public.tenant_playbook WHERE org_id = $1`;

async function readFromDatabase(db: Db, orgId: string): Promise<CompanyPlaybook | null> {
  const { rows } = await db.query(SELECT_PLAYBOOK, [orgId]);
  return rows.length === 0 ? null : CompanyPlaybook.parse(rows[0]);
}

/** The company's playbook, or null if no admin has set one. */
export function getCompanyPlaybook(ctx: TenantContext): Promise<CompanyPlaybook | null> {
  return forTenant(ctx, (db) => readFromDatabase(db, ctx.orgId));
}

/**
 * Creates or changes the company's playbook (the caller checks the role).
 * Fields left out keep their value; the first time, they start empty.
 */
export function updateCompanyPlaybook(ctx: TenantContext, change: PlaybookChange): Promise<CompanyPlaybook> {
  return forTenant(
    ctx,
    async (db) => {
      const current = await readFromDatabase(db, ctx.orgId);
      const next = {
        monthly_revenue_target:
          change.monthly_revenue_target !== undefined ? change.monthly_revenue_target : (current?.monthly_revenue_target ?? null),
        product_terms: change.product_terms ?? current?.product_terms ?? [],
        sign_off_steps: change.sign_off_steps ?? current?.sign_off_steps ?? [],
      };
      await db.query(
        `INSERT INTO public.tenant_playbook (org_id, monthly_revenue_target, product_terms, sign_off_steps, updated_by)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id) DO UPDATE SET
           monthly_revenue_target = EXCLUDED.monthly_revenue_target,
           product_terms = EXCLUDED.product_terms,
           sign_off_steps = EXCLUDED.sign_off_steps,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()`,
        [ctx.orgId, next.monthly_revenue_target, next.product_terms, next.sign_off_steps, ctx.userId],
      );
      return (await readFromDatabase(db, ctx.orgId))!;
    },
    { write: true },
  );
}
