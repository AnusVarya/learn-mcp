// Read-only queries on the organization plugin's tables in D1. A company is an
// `organization` row; each person in it has one `member` row with their role.
// We query D1 directly (rather than through Better Auth's API) because these
// run on every sign-in, and from the next step on every MCP request.

export type Membership = {
  organizationId: string;
  organizationName: string;
  role: string;
};

/** Every company the user belongs to, by name. */
export async function listMemberships(db: D1Database, userId: string): Promise<Membership[]> {
  const { results } = await db
    .prepare(
      `select m."organizationId", o."name" as "organizationName", m."role"
         from "member" m join "organization" o on o."id" = m."organizationId"
        where m."userId" = ?
        order by o."name"`,
    )
    .bind(userId)
    .all<Membership>();
  return results;
}

/** The user's membership in one company, or null if they aren't a member. */
export async function findMembership(
  db: D1Database,
  userId: string,
  organizationId: string,
): Promise<Membership | null> {
  return db
    .prepare(
      `select m."organizationId", o."name" as "organizationName", m."role"
         from "member" m join "organization" o on o."id" = m."organizationId"
        where m."userId" = ? and m."organizationId" = ?`,
    )
    .bind(userId, organizationId)
    .first<Membership>();
}

/**
 * The company a sign-in is for: the session's active company if the user is
 * still a member of it, otherwise their only company. Returns null when the
 * user has several companies and hasn't picked one (or has none).
 */
export async function chosenMembership(
  db: D1Database,
  userId: string,
  activeOrganizationId: unknown,
): Promise<Membership | null> {
  const memberships = await listMemberships(db, userId);
  if (typeof activeOrganizationId === "string") {
    const active = memberships.find((m) => m.organizationId === activeOrganizationId);
    if (active) return active;
  }
  return memberships.length === 1 ? (memberships[0] ?? null) : null;
}

export type CompanyMember = {
  name: string;
  email: string;
  role: string;
  joinedAt: string;
};

/**
 * The people in one company, by name, up to `limit`. Callers decide who may
 * see this; list_company_members allows admins only.
 */
export async function listCompanyMembers(
  db: D1Database,
  organizationId: string,
  limit: number,
): Promise<CompanyMember[]> {
  const { results } = await db
    .prepare(
      `select u."name", u."email", m."role", m."createdAt" as "joinedAt"
         from "member" m join "user" u on u."id" = m."userId"
        where m."organizationId" = ?
        order by u."name"
        limit ?`,
    )
    .bind(organizationId, limit)
    .all<CompanyMember>();
  return results;
}

/** The user IDs of everyone in one company now. For work that reaches each of them; names and emails aren't read. */
export async function listMemberIds(db: D1Database, organizationId: string): Promise<string[]> {
  const { results } = await db
    .prepare(`select "userId" from "member" where "organizationId" = ? order by "userId"`)
    .bind(organizationId)
    .all<{ userId: string }>();
  return results.map((row) => row.userId);
}

/** Company IDs in order, starting after `after` ("" for the first page). Only for the hourly sweep, never for a tool. */
export async function listCompanyIds(db: D1Database, after: string, limit: number): Promise<string[]> {
  const { results } = await db
    .prepare(`select "id" from "organization" where "id" > ? order by "id" limit ?`)
    .bind(after, limit)
    .all<{ id: string }>();
  return results.map((row) => row.id);
}
