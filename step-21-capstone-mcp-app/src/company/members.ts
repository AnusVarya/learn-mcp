import { env } from "cloudflare:workers";
import { getAuth } from "../auth/auth";
import type { Role, TenantContext } from "../tenant/context";

// Inviting and removing a company's members, for the admin-only tools.
//
// Better Auth's organization plugin has endpoints for these, but they expect
// a signed-in browser session (a cookie), not the connector's OAuth token. So
// the tools write through Better Auth's database adapter instead, the same
// one the plugin uses, and keep its rules themselves:
//   - every read and write is filtered by ctx.orgId, the company from the
//     verified token: a tool can't touch another company's members or
//     invitations, whatever email it's given;
//   - the caller's admin role is checked by the tool before it calls these
//     (hasRole), from the role read on this very request.
//
// The invitee accepts on this server's /accept-invitation page, signed in,
// through the plugin's own accept endpoint, which checks that their email
// matches the invitation and is verified (requireEmailVerificationOnInvitation
// in auth/plugins.ts; TENANCY.md explains what that means here).

/** How long an invitation can be accepted: the plugin's own default, 48 hours. */
const INVITATION_HOURS = 48;

type UserRow = { id: string; email: string };
type MemberRow = { id: string; organizationId: string; userId: string; role: string };
type InvitationRow = { id: string; organizationId: string; email: string; role: string | null; status: string; expiresAt: Date | string };

const adapter = async () => (await getAuth().$context).adapter;

/** The link the invitee opens. The server sends no email: the admin shares it. */
export const invitationLink = (invitationId: string): string => {
  const url = new URL("/accept-invitation", env.PUBLIC_URL);
  url.searchParams.set("id", invitationId);
  return url.href;
};

export type InviteResult =
  | { kind: "invited" | "already_invited"; link: string; expiresAt: string; role: Role }
  | { kind: "already_member" };

/** Invites `email` to the caller's company as `role`, or returns the invitation that's already waiting. */
export async function inviteMember(ctx: TenantContext, email: string, role: Role): Promise<InviteResult> {
  const db = await adapter();
  const address = email.trim().toLowerCase(); // Better Auth stores emails in lower case

  const user = await db.findOne<UserRow>({ model: "user", where: [{ field: "email", value: address }] });
  if (user) {
    const member = await db.findOne<MemberRow>({
      model: "member",
      where: [
        { field: "organizationId", value: ctx.orgId },
        { field: "userId", value: user.id },
      ],
    });
    if (member) return { kind: "already_member" };
  }

  const now = new Date();
  const pending = await db.findMany<InvitationRow>({
    model: "invitation",
    where: [
      { field: "organizationId", value: ctx.orgId },
      { field: "email", value: address },
      { field: "status", value: "pending" },
    ],
  });
  const live = pending.find((invitation) => new Date(invitation.expiresAt) > now);
  if (live) {
    // Asking again keeps one invitation per person, with the role asked for now.
    if (live.role !== role) {
      await db.update({
        model: "invitation",
        where: [
          { field: "id", value: live.id },
          { field: "organizationId", value: ctx.orgId },
        ],
        update: { role },
      });
    }
    return { kind: "already_invited", link: invitationLink(live.id), expiresAt: new Date(live.expiresAt).toISOString(), role };
  }

  const expiresAt = new Date(now.getTime() + INVITATION_HOURS * 60 * 60 * 1000);
  const created = await db.create<Record<string, unknown>, InvitationRow>({
    model: "invitation",
    data: {
      organizationId: ctx.orgId,
      email: address,
      role,
      status: "pending",
      expiresAt,
      createdAt: now,
      inviterId: ctx.userId,
    },
  });
  return { kind: "invited", link: invitationLink(created.id), expiresAt: expiresAt.toISOString(), role };
}

export type RemoveResult = { kind: "removed"; role: string; userId: string } | { kind: "not_member" } | { kind: "self" } | { kind: "last_admin" };

/**
 * Removes the member with `email` from the caller's company. Their very next
 * MCP call is refused, because the tenant module re-reads membership on every
 * request. Their stored consents and refresh tokens for this company are
 * deleted too, so their app can't quietly get a new access token for it.
 */
export async function removeMember(ctx: TenantContext, email: string): Promise<RemoveResult> {
  const db = await adapter();
  const user = await db.findOne<UserRow>({ model: "user", where: [{ field: "email", value: email.trim().toLowerCase() }] });
  // Same answer whether the person doesn't exist or belongs only to other
  // companies: this tool says nothing about anyone outside the caller's company.
  if (!user) return { kind: "not_member" };
  if (user.id === ctx.userId) return { kind: "self" };

  const inThisCompany = [
    { field: "organizationId", value: ctx.orgId },
    { field: "userId", value: user.id },
  ];
  const member = await db.findOne<MemberRow>({ model: "member", where: inThisCompany });
  if (!member) return { kind: "not_member" };

  if (member.role === "admin") {
    const admins = await db.count({
      model: "member",
      where: [
        { field: "organizationId", value: ctx.orgId },
        { field: "role", value: "admin" },
      ],
    });
    if (admins <= 1) return { kind: "last_admin" };
  }

  // The membership first: this is what takes their access away.
  await db.delete({ model: "member", where: [{ field: "id", value: member.id }, ...inThisCompany] });

  // Then what would let their app reconnect to this company without asking.
  // (Their current access token stops working on the next call anyway.)
  const theirsHere = [
    { field: "userId", value: user.id },
    { field: "referenceId", value: ctx.orgId },
  ];
  await db.deleteMany({ model: "oauthRefreshToken", where: theirsHere });
  await db.deleteMany({ model: "oauthConsent", where: theirsHere });
  await db.updateMany({
    model: "session",
    where: [
      { field: "userId", value: user.id },
      { field: "activeOrganizationId", value: ctx.orgId },
    ],
    update: { activeOrganizationId: null },
  });
  return { kind: "removed", role: member.role, userId: user.id };
}
