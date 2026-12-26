import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { inviteMember } from "../company/members";
import { logSafely } from "../db/safe-error";
import { hasRole, type TenantContext } from "../tenant/context";
import { adminOnly, toolError } from "./errors";
import { checkWriteLimit } from "./rate-limit";
import { CONFIRMATION_NOTE, ConfirmationArgs, requireConfirmation } from "../confirm/confirm";

const InviteMemberInput = z.strictObject({
  email: z.email().max(254).describe("The email address of the person to invite."),
  role: z.enum(["member", "admin"]).default("member").describe("Their role once they join: member (the default) or admin."),
});

const InviteMemberOutput = z.object({
  status: z.enum(["invited", "already_invited"]),
  link: z.string().describe("The link the person opens to accept. Share it with them: this server sends no email."),
  role: z.enum(["member", "admin"]),
  expiresAt: z.string().describe("When the link stops working (ISO 8601)."),
});

export function registerInviteMember(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invites someone to this company by email, as a member or an admin, and returns a link for them " +
        "to accept. Only company admins may use it; members get a permission error. This server sends no " +
        "email, so give the link to the user to pass on. The person must sign in with that same email " +
        "address, and it must be verified, before they can accept. Asking again for someone already " +
        "invited returns the same link." + " Inviting an admin needs confirmation." + CONFIRMATION_NOTE,
      inputSchema: InviteMemberInput.extend(ConfirmationArgs),
      outputSchema: InviteMemberOutput,
      annotations: {
        title: "Invite a member",
        readOnlyHint: false,
        destructiveHint: false, // adds an invitation; nothing existing is removed
        idempotentHint: true, // a second call returns the waiting invitation
        openWorldHint: false,
      },
    },
    async (args, ctx) => {
      const { email, role } = args;
      // Step 11: the per-user write limit, before anything else (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (!hasRole(tenant, "admin")) return adminOnly("invite people");
      // Step 16: inviting an admin hands over control of the company, so the
      // person confirms by typing the address. Inviting a member needs no confirmation.
      if (role === "admin") {
        const confirm = await requireConfirmation(ctx, tenant, {
          tool: "invite_member",
          args,
          summary: `This invites ${email} to join this company as an ADMIN. Once they accept, they can add and remove members, change the settings, playbook and policies, import orders and publish reports.`,
          typeToConfirm: email,
        });
        if (confirm) return confirm;
      }
      let result: Awaited<ReturnType<typeof inviteMember>>;
      try {
        result = await inviteMember(tenant, email, role);
      } catch (error) {
        logSafely("invite_member failed", error);
        return toolError("The invitation couldn't be saved right now. Nothing was changed. Try invite_member again in a moment.");
      }
      if (result.kind === "already_member") {
        return toolError(`${email} is already a member of this company. To change their role, remove them and invite them again.`);
      }
      const verb = result.kind === "invited" ? "Invited" : "Already invited";
      return {
        content: [
          {
            type: "text",
            text:
              `${verb} ${email} as ${result.role}. Share this link with them yourself (no email is sent): ${result.link}\n` +
              `It works until ${result.expiresAt}. They must sign in as ${email}, with a verified email address, to accept.`,
          },
        ],
        structuredContent: { status: result.kind, link: result.link, role: result.role, expiresAt: result.expiresAt },
      };
    },
  );
}
