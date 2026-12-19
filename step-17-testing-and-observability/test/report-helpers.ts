import { env } from "cloudflare:workers";
import type { Role, TenantContext, Tier } from "../src/tenant/context";
import { tenant } from "./helpers";

// Companies and people for the sales report tests (step 13).

export type Company = { orgId: string; tier: Tier; database: "shared" | "enterprise" };

/** A new member of the company, in D1. Each test uses its own, so they can't get in each other's way. */
export async function addMember(company: Company, role: Role = "member"): Promise<TenantContext> {
  const userId = `member-${crypto.randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(`insert into "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") values (?, ?, ?, 0, ?, ?)`).bind(
      userId,
      userId,
      `${userId}@stockroom.test`,
      now,
      now,
    ),
    env.AUTH_DB.prepare(`insert or ignore into "organization" ("id", "name", "slug", "createdAt") values (?, ?, ?, ?)`).bind(
      company.orgId,
      company.orgId,
      company.orgId,
      now,
    ),
    env.AUTH_DB.prepare(`insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, ?, ?)`).bind(
      `m-${userId}`,
      company.orgId,
      userId,
      role,
      now,
    ),
  ]);
  return tenant(userId, company.orgId, role, company.tier);
}

export const removeMember = (who: TenantContext) =>
  env.AUTH_DB.prepare(`delete from "member" where "userId" = ? and "organizationId" = ?`).bind(who.userId, who.orgId).run();

/** Changes someone's role in D1, as another admin would. Their tenant context keeps the role it was built with. */
export const setRole = (who: TenantContext, role: Role) =>
  env.AUTH_DB.prepare(`update "member" set "role" = ? where "userId" = ? and "organizationId" = ?`).bind(role, who.userId, who.orgId).run();
