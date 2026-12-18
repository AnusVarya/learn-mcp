import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { CompanyPlaybook, PLAYBOOK_LIMITS, PlaybookLine, updateCompanyPlaybook } from "../company/playbook";
import { hasRole, type TenantContext } from "../tenant/context";
import { adminOnly, databaseFailed, toolError } from "./errors";
import { checkWriteLimit } from "./rate-limit";
import { CONFIRMATION_NOTE, ConfirmationArgs, requireConfirmation } from "../confirm/confirm";

// update_company_playbook: what the company-playbook skill is built from
// (src/skills/company-playbook.ts). Admin only, and checked here on every
// call: the role was read from the membership table on this request.
//
// The limits are tight on purpose. Whatever an admin writes is shown to every
// member's model, so it is kept to short lines of plain words (PlaybookLine:
// no newlines, no Markdown), a few of them, stored as data and rendered as
// quoted data. That keeps the skill small, and keeps it reading as facts about
// the company rather than as instructions.

const UpdateCompanyPlaybookInput = z.strictObject({
  monthly_revenue_target: z
    .number()
    .min(0)
    .max(1_000_000_000_000)
    .multipleOf(0.01)
    .nullable()
    .optional()
    .describe(
      "Revenue the company aims for in a month, in its currency (0 or more, at most 2 decimals). null clears it. " +
        "Members subscribed to the sales.threshold_reached event hear when the month's sales reach it.",
    ),
  product_terms: z
    .array(PlaybookLine)
    .max(PLAYBOOK_LIMITS.productTerms)
    .optional()
    .describe(
      `Terms for the company's products, such as payment or delivery terms: at most ${PLAYBOOK_LIMITS.productTerms} ` +
        `lines of plain words, ${PLAYBOOK_LIMITS.lineLength} characters each. Replaces the current list; [] clears it.`,
    ),
  sign_off_steps: z
    .array(PlaybookLine)
    .max(PLAYBOOK_LIMITS.signOffSteps)
    .optional()
    .describe(
      `Who must approve a monthly review or a large order, in order: at most ${PLAYBOOK_LIMITS.signOffSteps} lines of ` +
        `plain words, ${PLAYBOOK_LIMITS.lineLength} characters each. Replaces the current list; [] clears it.`,
    ),
});

export function registerUpdateCompanyPlaybook(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "update_company_playbook",
    {
      title: "Update company playbook",
      description:
        "Changes this company's playbook: its monthly revenue target, product terms and sign-off steps, which every " +
        "member's assistant then reads through the company-playbook skill. Only company admins may use it; members " +
        "get a permission error. Pass only the fields the user asked to change; a list you pass replaces the old one. " +
        "Each line is plain words on one line, no Markdown. Confirm the new values with the user before calling it, " +
        "because they apply to everyone in the company." + CONFIRMATION_NOTE,
      inputSchema: UpdateCompanyPlaybookInput.extend(ConfirmationArgs),
      outputSchema: CompanyPlaybook,
      annotations: {
        title: "Update company playbook",
        readOnlyHint: false,
        destructiveHint: true, // replaces the company's current playbook
        idempotentHint: true, // the same values twice leave the same playbook
        openWorldHint: false,
      },
    },
    async (args, ctx) => {
      const { confirmation: _confirmation, typed_confirmation: _typed, ...change } = args;
      // Step 11: the per-user write limit, before anything else (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (!hasRole(tenant, "admin")) return adminOnly("change the company's playbook");
      if (change.monthly_revenue_target === undefined && change.product_terms === undefined && change.sign_off_steps === undefined) {
        return toolError("Nothing to change: pass at least one of monthly_revenue_target, product_terms and sign_off_steps.");
      }
      // Step 16: the playbook is what the model is told for everyone, so the person confirms by typing REPLACE.
      const changes = [
        change.monthly_revenue_target !== undefined ? `the monthly revenue target becomes ${change.monthly_revenue_target}` : null,
        change.product_terms !== undefined ? `the product terms are replaced by these ${change.product_terms.length}` : null,
        change.sign_off_steps !== undefined ? `the sign-off steps are replaced by these ${change.sign_off_steps.length}` : null,
      ].filter((c) => c !== null);
      const confirm = await requireConfirmation(ctx, tenant, {
        tool: "update_company_playbook",
        args,
        summary: `This changes the company playbook for everyone in this company: ${changes.join("; ")}. The old values are not kept.`,
        typeToConfirm: "REPLACE",
      });
      if (confirm) return confirm;
      let playbook: CompanyPlaybook;
      try {
        playbook = await updateCompanyPlaybook(tenant, change);
      } catch (error) {
        return databaseFailed("update_company_playbook", error, "Nothing was changed. Try the same call again in a moment.");
      }
      const target = playbook.monthly_revenue_target === null ? "not set" : String(playbook.monthly_revenue_target);
      return {
        content: [
          {
            type: "text",
            text:
              `Saved. Monthly revenue target: ${target}. Product terms: ${playbook.product_terms.length}. ` +
              `Sign-off steps: ${playbook.sign_off_steps.length}. Everyone in the company gets the new company-playbook ` +
              "skill from their next skill list, and their client may ask them to approve it again because it changed.",
          },
        ],
        structuredContent: playbook,
      };
    },
  );
}
