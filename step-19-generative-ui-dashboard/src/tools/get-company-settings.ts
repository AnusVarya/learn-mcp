import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { CompanySettings, getCompanySettings, MONTHS } from "../company/settings";
import type { TenantContext } from "../tenant/context";
import { databaseFailed, toolError } from "./errors";

const GetCompanySettingsOutput = CompanySettings.extend({
  fiscal_year_starts: z.string().describe("The fiscal year's first month, by name."),
});

export function registerGetCompanySettings(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Reads this company's settings: its currency, the month its fiscal year starts, and its sales " +
        "threshold (the order total at or above which an order counts as large). Use it before talking " +
        "about money in the company's own terms, or when the user asks about these settings. Any member may read them. " +
        "The sales tools always report money in Pakistani rupees (PKR), whatever currency is set here: they don't " +
        "convert, so never present their figures as this currency.",
      inputSchema: z.strictObject({}),
      outputSchema: GetCompanySettingsOutput,
      annotations: {
        title: "Get company settings",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      let settings: Awaited<ReturnType<typeof getCompanySettings>>;
      try {
        settings = await getCompanySettings(tenant);
      } catch (error) {
        return databaseFailed("get_company_settings", error, "Nothing was changed. Try get_company_settings again in a moment.");
      }
      // No shared default (book lesson 19.11): say so plainly instead.
      if (!settings) {
        return toolError(
          "This company's settings haven't been set up yet, so there's no currency, fiscal year or sales " +
            "threshold to use. Don't assume defaults. An admin of the company can set all three with " +
            "update_company_settings.",
        );
      }
      const fiscal_year_starts = MONTHS[settings.fiscal_year_start_month - 1]!;
      return {
        content: [
          {
            type: "text",
            text:
              `Currency: ${settings.currency}. Fiscal year starts in ${fiscal_year_starts}. ` +
              `Sales threshold: ${settings.sales_threshold} ${settings.currency}. Last changed ${settings.updated_at}.`,
          },
        ],
        structuredContent: { ...settings, fiscal_year_starts },
      };
    },
  );
}
