import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { removeMember } from "../company/members";
import { logSafely } from "../db/safe-error";
import { userState } from "../state/user-state-stub";
import { hasRole, type TenantContext } from "../tenant/context";
import { tenantEnvelope } from "../tenant/keys";
import { adminOnly, toolError } from "./errors";
import { checkWriteLimit } from "./rate-limit";
import { CONFIRMATION_NOTE, ConfirmationArgs, requireConfirmation } from "../confirm/confirm";

const RemoveMemberInput = z.strictObject({
  email: z.email().max(254).describe("The email address of the member to remove from this company."),
});

const RemoveMemberOutput = z.object({
  removed: z.literal(true),
  email: z.string(),
  formerRole: z.string(),
});

export function registerRemoveMember(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Removes a person from this company by their email address. They lose access at once: their " +
        "next call to this server is refused, and their apps must be reconnected to reach the company " +
        "again. Only company admins may use it; members get a permission error. An admin can't remove " +
        "themselves or the company's last admin." + CONFIRMATION_NOTE,
      inputSchema: RemoveMemberInput.extend(ConfirmationArgs),
      outputSchema: RemoveMemberOutput,
      annotations: {
        title: "Remove a member",
        readOnlyHint: false,
        destructiveHint: true, // takes away someone's access
        idempotentHint: true, // removing someone already gone changes nothing
        openWorldHint: false,
      },
    },
    async (args, ctx) => {
      const { email } = args;
      // Step 11: the per-user write limit, before anything else (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (!hasRole(tenant, "admin")) return adminOnly("remove people");
      // Step 16: the person confirms by typing the member's email (src/confirm/confirm.ts).
      const confirm = await requireConfirmation(ctx, tenant, {
        tool: "remove_member",
        args,
        summary: `This removes ${email} from this company. They lose access at once: their next call to this server is refused, and their event subscriptions end. To give them access again, an admin must invite them again.`,
        typeToConfirm: email,
      });
      if (confirm) return confirm;
      let result: Awaited<ReturnType<typeof removeMember>>;
      try {
        result = await removeMember(tenant, email);
      } catch (error) {
        logSafely("remove_member failed", error);
        return toolError("The member couldn't be removed right now. Check with list_company_members before trying again.");
      }
      switch (result.kind) {
        case "not_member":
          return toolError(`${email} isn't a member of this company, so there's no one to remove. Check the address with list_company_members.`);
        case "self":
          return toolError("An admin can't remove themselves. Ask another admin of this company to do it.");
        case "last_admin":
          return toolError(`${email} is this company's only admin, so removing them would leave no one to manage it. Make someone else an admin first.`);
        case "removed": {
          // Step 15: their event subscriptions go too, so being invited back
          // later doesn't start them again. If this fails nothing leaks: events
          // only go to current members, and a subscription ends within a day.
          const them = { ...tenantEnvelope(tenant), userId: result.userId };
          await userState(them).dropSubscriptions(them).catch((error: unknown) => logSafely("remove_member couldn't end subscriptions", error));
          return {
            content: [{ type: "text", text: `Removed ${email} (${result.role}) from this company. Their next call to this server is refused.` }],
            structuredContent: { removed: true as const, email, formerRole: result.role },
          };
        }
      }
    },
  );
}
