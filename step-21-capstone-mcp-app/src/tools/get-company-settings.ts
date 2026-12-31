import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { CompanySettings, getCompanySettings } from "../company/settings";
import type { TenantContext } from "../tenant/context";
import { databaseFailed, toolError } from "./errors";

export function registerGetCompanySettings(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Reads this company's settings: its currency and time zone. Use it before talking about money or " +
        "dates in the company's own terms, or when the user asks. Any member may read them.",
      inputSchema: z.strictObject({}),
      outputSchema: CompanySettings,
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
          "This company's settings haven't been set up yet, so there's no currency or time zone to use. " +
            "Don't assume defaults. A manager can set both with update_company_settings.",
        );
      }
      return {
        content: [
          { type: "text", text: `Currency: ${settings.currency}. Time zone: ${settings.time_zone}. Last changed ${settings.updated_at}.` },
        ],
        structuredContent: settings,
      };
    },
  );
}
