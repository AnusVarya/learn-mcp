import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { auditToolCalls } from "./audit/audit";
import { enforceToolScopes } from "./auth/scopes";
import { meterToolCalls } from "./usage/limit";
import { registerGetMyPlan } from "./tools/get-my-plan";
import { registerUpgradePlan } from "./tools/upgrade-plan";
import type { TenantContext } from "./tenant/context";
import { registerGetCompanySettings } from "./tools/get-company-settings";
import { registerInviteMember } from "./tools/invite-member";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListMyCompanies } from "./tools/list-my-companies";
import { registerRemoveMember } from "./tools/remove-member";
import { registerUpdateCompanySettings } from "./tools/update-company-settings";
import { registerFindProducts } from "./tools/find-products";
import { registerGetProduct } from "./tools/get-product";
import { registerGetStockLevels } from "./tools/get-stock-levels";
import { registerRecordStockMovement } from "./tools/record-stock-movement";
import { registerRecordStockCount } from "./tools/record-stock-count";
import { registerCreateProduct } from "./tools/create-product";
import { registerUpdateProduct } from "./tools/update-product";
import { registerListSuppliers } from "./tools/list-suppliers";
import { registerCreateSupplier } from "./tools/create-supplier";
import { registerUpdateSupplier } from "./tools/update-supplier";
import { registerSetSupplierPrice } from "./tools/set-supplier-price";
import { registerListPurchaseOrders } from "./tools/list-purchase-orders";
import { registerGetPurchaseOrder } from "./tools/get-purchase-order";
import { registerCreatePurchaseOrder } from "./tools/create-purchase-order";
import { registerReceivePurchaseOrder } from "./tools/receive-purchase-order";
import { registerApprovePurchaseOrder } from "./tools/approve-purchase-order";
import { registerMarkPurchaseOrderSent } from "./tools/mark-purchase-order-sent";
import { registerCancelPurchaseOrder } from "./tools/cancel-purchase-order";
import { registerOpenReorderForm } from "./tools/open-reorder-form";
import { registerShowInventoryDashboard } from "./tools/show-inventory-dashboard";
import { registerWidgetResources } from "./widgets/resources";
import { SERVER_VERSION } from "./version";

export type ServerOptions = {
  /**
   * Who is calling and for which company: user, company and current role,
   * from the verified token and the membership table (src/tenant/). Every
   * tool and resource registered below gets it; none takes a company or user
   * as an argument.
   */
  tenant: TenantContext;
};

// Which screen answers which kind of question. The host passes this to the
// model along with the tool descriptions, which say the same per tool.
const INSTRUCTIONS =
  "Stockroom Inventory: one company's products, stock, suppliers and purchase orders. Pick the screen by what " +
  "the user is trying to do: an overview or 'what needs attention' is show_inventory_dashboard; quantities or " +
  "what is low is get_stock_levels; wanting to order or restock is open_reorder_form; one order's progress is " +
  "get_purchase_order; the plan, limits or usage is get_my_plan. Open one screen per question, and don't repeat its figures in a long list afterwards.";

// The factory createMcpHandler calls on every request. Everything a request
// needs is created inside this function, so nothing about one request can
// leak into another through module scope.
export function createServer(options: ServerOptions): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-21", version: SERVER_VERSION }, { instructions: INSTRUCTIONS });
  // Every tool registered from here on needs its scope from TOOL_SCOPES
  // (src/auth/scopes.ts). An unlisted tool fails at registration.
  enforceToolScopes(server);
  // Every tool call is timed and written to the audit log (src/audit/audit.ts).
  auditToolCalls(server, options.tenant);
  // Every tool call checks the company's plan and takes a unit before it runs
  // (src/usage/). After the audit wrapper, so refused calls are logged too.
  meterToolCalls(server, options.tenant);

  // The company itself: which companies the user is in (no switching), its
  // settings (managers change them) and its members (managers invite and remove).
  registerListMyCompanies(server, env.AUTH_DB, options.tenant);
  registerListCompanyMembers(server, env.AUTH_DB, options.tenant);
  registerInviteMember(server, options.tenant);
  registerRemoveMember(server, options.tenant);
  registerGetCompanySettings(server, options.tenant);
  registerUpdateCompanySettings(server, options.tenant);

  // Products and stock, suppliers, purchase orders.
  registerFindProducts(server, options.tenant);
  registerGetProduct(server, options.tenant);
  registerGetStockLevels(server, options.tenant);
  registerRecordStockMovement(server, options.tenant);
  registerRecordStockCount(server, options.tenant);
  registerCreateProduct(server, options.tenant);
  registerUpdateProduct(server, options.tenant);
  registerListSuppliers(server, options.tenant);
  registerCreateSupplier(server, options.tenant);
  registerUpdateSupplier(server, options.tenant);
  registerSetSupplierPrice(server, options.tenant);
  registerListPurchaseOrders(server, options.tenant);
  registerGetPurchaseOrder(server, options.tenant);
  registerCreatePurchaseOrder(server, options.tenant);
  registerReceivePurchaseOrder(server, options.tenant);
  registerApprovePurchaseOrder(server, options.tenant);
  registerMarkPurchaseOrderSent(server, options.tenant);
  registerCancelPurchaseOrder(server, options.tenant);
  registerOpenReorderForm(server, options.tenant);
  registerShowInventoryDashboard(server, options.tenant);

  // The company's plan: everyone sees it, managers upgrade it.
  registerGetMyPlan(server, options.tenant);
  registerUpgradePlan(server, options.tenant);

  // Widgets (MCP Apps), as ui:// resources.
  registerWidgetResources(server);

  return server;
}
