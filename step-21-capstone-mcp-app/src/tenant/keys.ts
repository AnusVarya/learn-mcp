import * as z from "zod";
import type { TenantContext } from "./context";

// Names for everything the server stores or sends outside Postgres, built
// only from the tenant context, so two companies can never share an entry
// (book lesson 18.12). Later steps must use these, never a hand-built string:
//   - tenantKey: Workers KV keys and cache entries (settings in this step).
//   - tenantObjectName / companyObjectName: Durable Object names (step 11).
//   - TenantEnvelope: what every queue message, Workflow run, task and event
//     carries (steps 12 to 15), so its handler knows whose work it is and can
//     re-check that user's membership before acting.
//
// None of them takes an ID from tool input: they read the verified context.

/** Every part of a name: no empty parts, and no ":" (the separator). */
const NamePart = z
  .string()
  .min(1, "A key part can't be empty.")
  .max(200, "A key part can be at most 200 characters.")
  .refine((part) => !part.includes(":"), "A key part can't contain ':'.");

// A ":" inside a part would make two different keys look alike, for example
// tenantKey(ctx, "a:b") and tenantKey(ctx, "a", "b"), or let a part pretend
// to start a new company segment. So it's refused rather than escaped.
function checked(part: string, what: string): string {
  const result = NamePart.safeParse(part);
  if (!result.success) throw new Error(`${what}: ${result.error.issues[0]?.message ?? "invalid"}`);
  return part;
}

/** A KV key (or cache key) for this company: `org:<orgId>:<parts...>`. */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company, such as \"settings\".");
  return ["org", checked(ctx.orgId, "company"), ...parts.map((p) => checked(p, "key part"))].join(":");
}

/** A Durable Object name for one person in one company: `org:<orgId>:user:<userId>`. */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">): string {
  return `org:${checked(ctx.orgId, "company")}:user:${checked(ctx.userId, "user")}`;
}

/** A Durable Object name for state the whole company shares: `org:<orgId>`. */
export function companyObjectName(ctx: Pick<TenantContext, "orgId">): string {
  return `org:${checked(ctx.orgId, "company")}`;
}

/**
 * What every piece of background work carries: whose company, whose request,
 * and which request started it. A handler parses it with this schema and
 * re-checks the user's current membership and role before touching data.
 */
export const TenantEnvelope = z.object({
  orgId: NamePart,
  userId: NamePart,
  requestId: z.string().min(1).max(200),
});
export type TenantEnvelope = z.infer<typeof TenantEnvelope>;

/** The envelope for work started by this request. */
export function tenantEnvelope(ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">): TenantEnvelope {
  return TenantEnvelope.parse({ orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId });
}

/** A Workflow run ID for this company (Cloudflare allows no ":" there): `po-<orgId>-<parts...>`. */
export function companyRunId(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  const id = ["po", checked(ctx.orgId, "company"), ...parts.map((p) => checked(p, "run part"))].join("-");
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new Error("That can't be a Workflow run ID.");
  return id;
}
