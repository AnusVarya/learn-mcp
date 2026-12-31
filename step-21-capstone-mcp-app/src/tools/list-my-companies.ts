import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { listMemberships } from "../auth/membership";
import { logSafely } from "../db/safe-error";
import type { TenantContext } from "../tenant/context";
import { toolError } from "./errors";
import { untrusted } from "../shared/untrusted";

// Which companies the user belongs to, and which one this connection is for.
// It changes nothing: a token speaks for one company for its whole life
// (src/tenant/context.ts), and no tool switches it. To work in another
// company, the user connects again and picks it on the company page.

const Company = z.object({
  name: z.string(),
  role: z.enum(["admin", "member"]).describe("The user's role in that company."),
  current: z.boolean().describe("True for the company this connection works in."),
});

const ListMyCompaniesOutput = z.object({
  companies: z.array(Company).describe("Every company the user belongs to, by name."),
  howToSwitch: z.string().describe("What the user must do to work in another company."),
});

const HOW_TO_SWITCH =
  "This connection works in one company only, and no tool can change it. To work in another company, " +
  "disconnect Stockroom in the app's connector settings, connect again, and choose that company when asked.";

export function registerListMyCompanies(server: McpServer, db: D1Database, tenant: TenantContext): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "Lists the companies the user belongs to, with their role in each, and marks the one this " +
        "connection works in. Use it when the user asks which companies they can use or wants data " +
        "from another company. It can't switch companies: tell the user to reconnect and choose the " +
        "other company, as the result explains.",
      inputSchema: z.strictObject({}),
      outputSchema: ListMyCompaniesOutput,
      annotations: {
        title: "List my companies",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      let memberships: Awaited<ReturnType<typeof listMemberships>>;
      try {
        memberships = await listMemberships(db, tenant.userId);
      } catch (error) {
        logSafely("list_my_companies failed", error);
        return toolError("Your companies couldn't be read right now. Nothing was changed. Try list_my_companies again in a moment.");
      }
      const companies = memberships.map((m) => ({
        name: m.organizationName,
        role: m.role === "admin" ? ("admin" as const) : ("member" as const),
        current: m.organizationId === tenant.orgId,
      }));
      const lines = companies.map((c) => `- ${c.name} (${c.role})${c.current ? " ← this connection" : ""}`);
      return {
        content: [{ type: "text", text: [`You belong to ${companies.length} company(ies):`, untrusted("company names", lines.join("\n")), "", HOW_TO_SWITCH].join("\n") }],
        structuredContent: { companies, howToSwitch: HOW_TO_SWITCH },
      };
    },
  );
}
