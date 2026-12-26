import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { auditToolCalls } from "./audit/audit";
import { enforceToolScopes } from "./auth/scopes";
import { registerEvents } from "./events/protocol";
import { registerReportTasks } from "./reports/tasks";
import type { TenantContext } from "./tenant/context";
import { registerGetMyPlan } from "./tools/get-my-plan";
import { registerUpgradePlan } from "./tools/upgrade-plan";
import { meterToolCalls } from "./usage/limit";
import { registerApproveReport } from "./tools/approve-report";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerBulkImportOrders } from "./tools/bulk-import-orders";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerConfirmSalesReport } from "./tools/confirm-sales-report";
import { registerCreateOrder } from "./tools/create-order";
import { registerDraftOrderTools } from "./tools/draft-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerGenerateSalesReport } from "./tools/generate-sales-report";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerShowDashboard } from "./tools/show-dashboard";
import { registerGetCompanySettings } from "./tools/get-company-settings";
import { registerGetImportStatus } from "./tools/get-import-status";
import { registerGetReportStatus } from "./tools/get-report-status";
import { registerInviteMember } from "./tools/invite-member";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListOrders } from "./tools/list-orders";
import { registerOpenOrderForm } from "./tools/open-order-form";
import { registerListRecentEvents } from "./tools/list-recent-events";
import { registerListMyCompanies } from "./tools/list-my-companies";
import { registerRemoveMember } from "./tools/remove-member";
import { registerUpdateCompanySettings } from "./tools/update-company-settings";
import { registerAddPolicyDocument } from "./tools/add-policy-document";
import { registerFindProducts } from "./tools/find-products";
import { registerSearchSalesPolicy } from "./tools/search-sales-policy";
import { registerStartSalesReport } from "./tools/start-sales-report";
import { registerUpdateCompanyPlaybook } from "./tools/update-company-playbook";
import { registerSkills } from "./skills/source";
import { registerWidgetResources } from "./widgets/resources";
import { SERVER_VERSION } from "./version";

export type ServerOptions = {
  /**
   * Who is calling and for which company: user, company, current role and
   * tier, from the verified token and the membership table (src/tenant/).
   * Every tool, resource and prompt registered below gets it; none takes a
   * company or user as an argument.
   */
  tenant: TenantContext;
};

// The factory createMcpHandler calls on every request. Everything a request
// needs is created inside this function, so nothing about one request can
// leak into another through module scope.
//
// Step 5 moves the business data to Neon Postgres (src/db/client.ts). D1
// stays for auth data only, which is all list_company_members reads.
//
// The sales tools only read, through fixed SQL we wrote (src/sales/), and
// each is scoped to options.tenant.orgId: the company comes from the
// verified token, never from the model. None of them accepts SQL. Step 6
// adds list_orders (paged) and get_sales_summary (totals that fit a reply),
// and create_order, the first tool that writes, in one transaction.
export function createServer(options: ServerOptions): McpServer {
  // Step 18: the release version (src/version.ts), so a client shows which release it talks to.
  const server = new McpServer({ name: "learn-mcp-step-20", version: SERVER_VERSION });
  // Step 16: from here on, every tool registered needs its scope from
  // TOOL_SCOPES (src/auth/scopes.ts), checked by the SDK before the tool runs.
  // An unlisted tool fails here, at registration, instead of shipping open.
  enforceToolScopes(server);
  // Step 16: every tool call is timed and written to the audit log, and an
  // unexpected throw becomes a plain error instead of reaching the client
  // with its detail (src/audit/audit.ts).
  auditToolCalls(server, options.tenant);
  // Step 20: the company's plan and monthly units are checked before every
  // tool runs (src/usage/limit.ts).
  meterToolCalls(server, options.tenant);

  registerDescribeSchema(server, options.tenant);
  registerAnswerBusinessQuestion(server, options.tenant);
  registerCompareDesigns(server, options.tenant);
  registerListOrders(server, options.tenant);
  registerGetSalesSummary(server, options.tenant);
  // Step 19: the intent-driven dashboard, several panels on one screen.
  registerShowDashboard(server, options.tenant);
  registerCreateOrder(server, options.tenant);
  // Step 9: opens the OrderForm widget, which calls create_order itself.
  registerOpenOrderForm(server, options.tenant);
  registerListCompanyMembers(server, env.AUTH_DB, options.tenant);

  // Step 7: the company itself. Which companies the user is in (no switching),
  // its settings (admins change them), and its members (admins invite and remove).
  registerListMyCompanies(server, env.AUTH_DB, options.tenant);
  registerGetCompanySettings(server, options.tenant);
  registerUpdateCompanySettings(server, options.tenant);
  registerInviteMember(server, options.tenant);
  registerRemoveMember(server, options.tenant);

  // Step 8: search by meaning, in the company's own policies and catalog, and
  // admins adding the policies it searches.
  registerSearchSalesPolicy(server, options.tenant);
  registerFindProducts(server, options.tenant);
  registerAddPolicyDocument(server, options.tenant);

  // Step 9: the widgets (MCP Apps), as ui:// resources. They hold no data,
  // only the page; each tool that shows one still scopes its result to
  // options.tenant. No prompts: reusable procedures are skills (below).
  registerWidgetResources(server);

  // Step 10: Skills over MCP. The shared skills in skills/ for every
  // company, and a company-playbook skill built from the caller's company's
  // own playbook, which its admins change with update_company_playbook.
  // src/skills/source.ts decides which skills this caller sees.
  registerUpdateCompanyPlaybook(server, options.tenant);
  registerSkills(server, options.tenant);

  // Step 11: a draft order kept between messages in the user's own UserState
  // Durable Object, submitted to Neon with the same logic as create_order.
  registerDraftOrderTools(server, options.tenant);

  // Step 12: many orders at once, from CSV, created in the background by the
  // Worker's queue consumer (src/imports/), and how far each import has got.
  registerBulkImportOrders(server, options.tenant);
  registerGetImportStatus(server, options.tenant);

  // Step 13: a year's sales report, built in the background by the
  // generate_sales_report Workflow (src/reports/), and how far it has got.
  // It's published to the company only once an admin approves it.
  registerStartSalesReport(server, options.tenant);
  registerGetReportStatus(server, options.tenant);
  registerApproveReport(server, options.tenant);

  // Step 14: the same report as an MCP task, for clients that support the
  // Tasks extension. The three tools above stay for those that don't.
  // confirm_sales_report answers a long report's question for those clients.
  registerGenerateSalesReport(server, options.tenant);
  registerConfirmSalesReport(server, options.tenant);
  registerReportTasks(server, options.tenant);

  // Step 15: the Events extension. Orders write their events to an outbox in
  // Neon (src/sales/place-order.ts); this is how a client subscribes or polls.
  // list_recent_events gives the same events to clients that can do neither.
  registerEvents(server, options.tenant);
  registerListRecentEvents(server, options.tenant);

  // Step 20: the plan and its usage, and upgrading it outside the chat.
  registerGetMyPlan(server, options.tenant);
  registerUpgradePlan(server, options.tenant);

  return server;
}
