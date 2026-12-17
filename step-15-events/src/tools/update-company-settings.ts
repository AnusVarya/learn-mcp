import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { CompanySettings, MONTHS, SettingsIncomplete, updateCompanySettings } from "../company/settings";
import { hasRole, type TenantContext } from "../tenant/context";
import { adminOnly, databaseFailed, toolError } from "./errors";
import { checkWriteLimit } from "./rate-limit";

const UpdateCompanySettingsInput = z.object({
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/, "Use a three-letter ISO 4217 code, such as PKR or USD.")
    .optional()
    .describe("Three-letter ISO 4217 currency code, such as PKR or USD."),
  fiscal_year_start_month: z
    .number()
    .int()
    .min(1)
    .max(12)
    .optional()
    .describe("The month the fiscal year starts, as a number: 1 = January, 7 = July."),
  sales_threshold: z
    .number()
    .min(0)
    .max(1_000_000_000_000)
    .multipleOf(0.01)
    .optional()
    .describe("Order total, in the company's currency, at or above which an order counts as large. 0 or more, at most 2 decimals."),
});

export function registerUpdateCompanySettings(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Changes this company's settings: currency, fiscal year start month and sales threshold. " +
        "Only company admins may use it; members get a permission error. Pass only the fields the user " +
        "asked to change. The first time a company sets them, all three are needed. Confirm the new " +
        "values with the user before calling it, because they apply to everyone in the company.",
      inputSchema: UpdateCompanySettingsInput,
      outputSchema: CompanySettings,
      annotations: {
        title: "Update company settings",
        readOnlyHint: false,
        destructiveHint: true, // replaces the company's current values
        idempotentHint: true, // the same values twice leave the same settings
        openWorldHint: false,
      },
    },
    async (change) => {
      // Step 11: the per-user write limit, before anything else (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (!hasRole(tenant, "admin")) return adminOnly("change the company's settings");
      if (change.currency === undefined && change.fiscal_year_start_month === undefined && change.sales_threshold === undefined) {
        return toolError("Nothing to change: pass at least one of currency, fiscal_year_start_month and sales_threshold.");
      }
      let settings: Awaited<ReturnType<typeof updateCompanySettings>>;
      try {
        settings = await updateCompanySettings(tenant, change);
      } catch (error) {
        if (error instanceof SettingsIncomplete) {
          return toolError(`${error.message} Ask the user for them, then call update_company_settings with all three.`);
        }
        return databaseFailed("update_company_settings", error, "Nothing was changed. Try the same call again in a moment.");
      }
      return {
        content: [
          {
            type: "text",
            text:
              `Saved. Currency: ${settings.currency}. Fiscal year starts in ${MONTHS[settings.fiscal_year_start_month - 1]}. ` +
              `Sales threshold: ${settings.sales_threshold} ${settings.currency}. Everyone in the company sees these now ` +
              "(other locations may take up to a minute).",
          },
        ],
        structuredContent: settings,
      };
    },
  );
}
