import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import type { TenantContext } from "../tenant/context";
import { forTenant } from "../db/client";
import { type FormOptions, orderFormOptions } from "../sales/form-options";
import { widgetUri } from "../widgets/resources";
import { databaseFailed } from "./errors";

// Step 9: opens the OrderForm widget (widgets/order-form/). This tool only
// reads: it returns what the form offers to pick from. The order is created
// later, inside the widget, when the user presses "Place order": the widget
// calls create_order back through the host (app.callServerTool), and that
// call is signed in, checked and scoped to the company like any other.
//
// Payload: at most MAX_OPTIONS customers and MAX_OPTIONS products, about
// 30 KB as structuredContent. The text stays short on purpose: it's for the
// model, which doesn't need the lists to know a form is open.

const MAX_OPTIONS = 200;
const MAX_LINES = 50;

const OpenOrderFormInput = z.strictObject({
  customer: z
    .string()
    .trim()
    .min(1)
    .max(254)
    .optional()
    .describe("Fill in this customer if the user named one: their name or email, as they said it."),
  lines: z
    .array(
      z.strictObject({
        product: z.string().trim().min(1).max(100).describe("The product's name, as the user said it."),
        quantity: z.number().int().min(1).max(10_000).describe("Whole units."),
      }),
    )
    .max(MAX_LINES)
    .optional()
    .describe("Fill in these products and quantities if the user named any."),
});

const OpenOrderFormOutput = z.object({
  customers: z.array(z.object({ name: z.string(), email: z.string(), city: z.string() })),
  products: z.array(
    z.object({
      name: z.string(),
      category: z.string(),
      list_price: z.number().describe("Today's list price, in Pakistani rupees."),
    }),
  ),
  more_customers: z.boolean().describe("True when only the first customers are listed."),
  more_products: z.boolean().describe("True when only the first products are listed."),
  prefill: z.object({
    customer: z.string().nullable(),
    lines: z.array(z.object({ product: z.string(), quantity: z.number().int() })),
  }),
});

export function registerOpenOrderForm(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open the order form",
      description:
        "Opens an order form in the chat for a new order: the user picks one of the company's customers, the " +
        "products and quantities, sees the total at today's list prices, and presses Place order themselves. " +
        "Use it whenever the user wants to place, enter, record or write up a new order, or asks for an order " +
        "form, for example 'I need to put in an order for Liberty Grocers' or 'order 10 Basmati Rice 5kg and " +
        "5 Black Tea 950g for Gulshan Mart'. Pass the customer and products the user already named and the " +
        "form starts filled in; leave out anything they didn't say. Prefer it to create_order, because the " +
        "user checks the order before it's placed. This tool creates nothing: the order exists only once the " +
        "user presses Place order. If the user says they can't see a form, confirm the details with them in " +
        "the chat and use create_order instead.",
      inputSchema: OpenOrderFormInput,
      outputSchema: OpenOrderFormOutput,
      annotations: {
        title: "Open the order form",
        readOnlyHint: true, // it only lists customers and products; the form's create_order call writes
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: widgetUri("order-form") } },
    },
    async ({ customer, lines }) => {
      let options: FormOptions;
      try {
        // The company comes from the tenant context (the verified token), never from the request.
        options = await forTenant(tenant, (db) => orderFormOptions(db, tenant.orgId, MAX_OPTIONS));
      } catch (error) {
        return databaseFailed("open_order_form", error, "Nothing was changed. Try the same call again in a moment.");
      }

      const prefill = { customer: customer ?? null, lines: lines ?? [] };
      const text =
        options.customers.length === 0 || options.products.length === 0
          ? "This company has no customers or no products yet, so there's nothing to order. Orders need an " +
            "existing customer and products."
          : `Opened the order form with ${options.customers.length} customers and ${options.products.length} ` +
            "products. The user places the order from the form; don't call create_order for it unless they ask " +
            "you to. You'll be told when it's placed.";
      return { content: [{ type: "text", text }], structuredContent: { ...options, prefill } };
    },
  );
}
