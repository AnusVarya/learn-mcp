import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import type { Identity } from "./auth/identity";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListOrders } from "./tools/list-orders";

export type ServerOptions = {
  /**
   * Who is calling: user, company and current role, from the verified token
   * and the membership table (auth/identity.ts). Every tool registered below
   * can read it; none takes these as arguments.
   */
  identity: Identity;
};

// The factory createMcpHandler calls on every request. Everything a request
// needs is created inside this function, so nothing about one request can
// leak into another through module scope.
//
// Step 5 moves the business data to Neon Postgres (src/db/client.ts). D1
// stays for auth data only, which is all list_company_members reads.
//
// The sales tools only read, through fixed SQL we wrote (src/sales/), and
// each is scoped to options.identity.orgId: the company comes from the
// verified token, never from the model. None of them accepts SQL. Step 6
// adds list_orders (paged) and get_sales_summary (totals that fit a reply),
// and create_order, the first tool that writes, in one transaction.
export function createServer(options: ServerOptions): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-06", version: "0.1.0" });

  registerDescribeSchema(server, options.identity);
  registerAnswerBusinessQuestion(server, options.identity);
  registerCompareDesigns(server, options.identity);
  registerListOrders(server, options.identity);
  registerGetSalesSummary(server, options.identity);
  registerCreateOrder(server, options.identity);
  registerListCompanyMembers(server, env.AUTH_DB, options.identity);

  return server;
}
