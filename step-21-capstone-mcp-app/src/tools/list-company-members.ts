import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { hasRole, type TenantContext } from "../tenant/context";
import { type CompanyMember, listCompanyMembers } from "../auth/membership";
import { toolError } from "./errors";
import { logSafely } from "../db/safe-error";
import { untrusted } from "../shared/untrusted";

// Companies in this step are small teams. A larger list is cut at this size,
// and the result says so, to keep it small enough for a model's context.
const MAX_MEMBERS = 100;

const Member = z.object({
  name: z.string().describe("The person's name."),
  email: z.string().describe("The email address they sign in with."),
  role: z.enum(["admin", "member"]).describe("Their role in the company: admin or member."),
  joinedAt: z.string().describe("When they joined the company, as an ISO 8601 timestamp."),
});

const ListCompanyMembersOutput = z.object({
  members: z.array(Member).describe("The company's members, by name."),
  truncated: z.boolean().describe(`True when the company has more than ${MAX_MEMBERS} members and only the first ${MAX_MEMBERS} are listed.`),
});

/** D1 returns Better Auth's dates as text or a number; always answer ISO 8601. */
function toIsoDate(value: unknown): string {
  const date = new Date(value as string | number);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

export function registerListCompanyMembers(server: McpServer, db: D1Database, tenant: TenantContext): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Lists the people in the user's company with each person's name, email, role (admin " +
        "or member) and join date. Only company admins may use it; for anyone else it returns " +
        "a permission error, so don't call it again for the same user. Use it when an admin " +
        "asks who is in their team or company.",
      // No inputs: the company is the one the user connected as, never chosen by the model.
      inputSchema: z.strictObject({}),
      outputSchema: ListCompanyMembersOutput,
      annotations: {
        title: "List company members",
        readOnlyHint: true, // only reads
        destructiveHint: false,
        idempotentHint: true, // reading twice changes nothing
        openWorldHint: false, // reads only this server's own auth database
      },
    },
    async () => {
      // The role was read from the membership table for this very request
      // (src/tenant/context.ts), so a demotion is enforced on the next call.
      if (!hasRole(tenant, "admin")) {
        return toolError(
          "Forbidden (403): only admins of this company can list its members, and this user " +
            "is a member. Tell the user to ask one of their company's admins. Don't retry: " +
            "the answer won't change unless an admin changes their role.",
        );
      }

      let rows: CompanyMember[];
      try {
        // One more than the limit, to tell whether the list was cut short.
        rows = await listCompanyMembers(db, tenant.orgId, MAX_MEMBERS + 1);
      } catch (error) {
        // The real error goes to Workers Logs; the model gets a safe message.
        logSafely("list_company_members failed", error);
        return toolError(
          "The member list couldn't be read right now. Nothing was changed. Try " +
            "list_company_members again in a moment.",
        );
      }
      const truncated = rows.length > MAX_MEMBERS;
      const members = rows.slice(0, MAX_MEMBERS).map((row) => ({
        name: row.name,
        email: row.email,
        role: row.role === "admin" ? ("admin" as const) : ("member" as const),
        joinedAt: toIsoDate(row.joinedAt),
      }));

      const lines = members.map((m) => `- ${m.name} <${m.email}> · ${m.role} · joined ${m.joinedAt}`);
      const text = [
        `${members.length} member(s)${truncated ? ` (only the first ${MAX_MEMBERS} are shown)` : ""}:`,
        // Display names are whatever each person typed when they signed up.
        untrusted("member names", lines.join("\n")),
      ].join("\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: { members, truncated },
      };
    },
  );
}
