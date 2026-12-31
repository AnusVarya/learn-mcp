import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { CompanySettings, isTimeZone, SettingsIncomplete, updateCompanySettings } from "../company/settings";
import { hasRole, type TenantContext } from "../tenant/context";
import { adminOnly, databaseFailed, toolError } from "./errors";
import { checkWriteLimit } from "./rate-limit";
import { CONFIRMATION_NOTE, ConfirmationArgs, requireConfirmation } from "../confirm/confirm";

const UpdateCompanySettingsInput = z.strictObject({
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/, "Use a three-letter ISO 4217 code, such as PKR or USD.")
    .max(3)
    .optional()
    .describe("Three-letter ISO 4217 currency code, such as PKR or USD."),
  time_zone: z
    .string()
    .trim()
    .max(64)
    .refine(isTimeZone, "Use an IANA time zone name, such as Asia/Karachi.")
    .optional()
    .describe("IANA time zone name, such as Asia/Karachi or Europe/London."),
});

export function registerUpdateCompanySettings(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Changes this company's settings: currency and time zone. " +
        "Only company admins may use it; members get a permission error. Pass only the fields the user " +
        "asked to change. The first time a company sets them, both are needed. Confirm the new " +
        "values with the user before calling it, because they apply to everyone in the company." + CONFIRMATION_NOTE,
      inputSchema: UpdateCompanySettingsInput.extend(ConfirmationArgs),
      outputSchema: CompanySettings,
      annotations: {
        title: "Update company settings",
        readOnlyHint: false,
        destructiveHint: true, // replaces the company's current values
        idempotentHint: true, // the same values twice leave the same settings
        openWorldHint: false,
      },
    },
    async (args, ctx) => {
      const { confirmation: _confirmation, typed_confirmation: _typed, ...change } = args;
      // Step 11: the per-user write limit, before anything else (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (!hasRole(tenant, "admin")) return adminOnly("change the company's settings");
      if (change.currency === undefined && change.time_zone === undefined) {
        return toolError("Nothing to change: pass at least one of currency and time_zone.");
      }
      const changes = [
        change.currency !== undefined ? `currency becomes ${change.currency}` : null,
        change.time_zone !== undefined ? `the time zone becomes ${change.time_zone}` : null,
      ].filter((c) => c !== null);
      const confirm = await requireConfirmation(ctx, tenant, {
        tool: "update_company_settings",
        args,
        summary: `This changes the settings for everyone in this company: ${changes.join("; ")}.`,
        typeToConfirm: "UPDATE",
      });
      if (confirm) return confirm;
      let settings: Awaited<ReturnType<typeof updateCompanySettings>>;
      try {
        settings = await updateCompanySettings(tenant, change);
      } catch (error) {
        if (error instanceof SettingsIncomplete) {
          return toolError(`${error.message} Ask the user for them, then call update_company_settings with both.`);
        }
        return databaseFailed("update_company_settings", error, "Nothing was changed. Try the same call again in a moment.");
      }
      return {
        content: [
          {
            type: "text",
            text: `Saved. Currency: ${settings.currency}. Time zone: ${settings.time_zone}. Everyone in the company uses these now.`,
          },
        ],
        structuredContent: settings,
      };
    },
  );
}
