import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import type { TenantContext } from "../tenant/context";
import { tenantEnvelope } from "../tenant/keys";
import { forTenant } from "../db/client";
import { publishEvents } from "../events/queue";
import { OrderRejected } from "../sales/create-order";
import { type PlacedOrder, placeOrder } from "../sales/place-order";
import { markdownTable } from "../sales/results";
import { databaseFailed, toolError } from "./errors";
import { checkWriteLimit } from "./rate-limit";

export const MAX_LINES = 50;
export const MAX_QUANTITY = 10_000;

// Tight limits: the schema itself refuses most mistakes before any code runs,
// and every field says exactly what it wants.
const CreateOrderInput = z.strictObject({
  customer: z
    .string()
    .trim()
    .min(1)
    .max(254)
    .describe("The customer's exact name or email, as list_orders or get_sales_summary shows it (any case)."),
  order_date: z.iso.date().max(10).optional().describe("The order's date (YYYY-MM-DD), today or earlier. Leave out for today."),
  lines: z
    .array(
      z.strictObject({
        product: z.string().trim().min(1).max(100).describe("The product's exact name (any case)."),
        quantity: z.number().int().min(1).max(MAX_QUANTITY).describe(`Whole units, 1 to ${MAX_QUANTITY}.`),
      }),
    )
    .min(1)
    .max(MAX_LINES)
    .describe(`What the customer buys: one entry per product, 1 to ${MAX_LINES} products. Prices come from the product list.`),
});

// Exported for submit_draft (step 11), which returns the same order.
export const CreateOrderOutput = z.object({
  order_id: z.string(),
  order_date: z.string(),
  customer: z.string(),
  customer_email: z.string(),
  city: z.string(),
  lines: z.array(
    z.object({
      product: z.string(),
      quantity: z.number().int(),
      unit_price: z.number().describe("Today's list price, now fixed for this order. Pakistani rupees."),
      line_total: z.number(),
    }),
  ),
  units: z.number().int(),
  total: z.number().describe("The order's total, in Pakistani rupees."),
});

export function registerCreateOrder(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Records a new order for one of the user's company's existing customers, at today's list prices, and " +
        "returns it with its new order number and total. Prefer open_order_form, which lets the user check " +
        "and place the order themselves in a form. Use this tool only when the user has confirmed the " +
        "customer, every product and every quantity in the chat, or says they can't see the form. Every call " +
        "creates another order, so don't call it again to retry a success. It can't add customers or " +
        "products, or change or cancel an order. Money is in Pakistani rupees (PKR).",
      inputSchema: CreateOrderInput,
      outputSchema: CreateOrderOutput,
      annotations: {
        title: "Create an order",
        readOnlyHint: false, // it writes an order
        destructiveHint: false, // it only adds; nothing existing is changed or removed
        idempotentHint: false, // the same call twice makes two orders
        openWorldHint: false, // only this company's own database
      },
    },
    async ({ customer, order_date, lines }) => {
      // Step 11: the per-user write limit, before anything else (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      // One line per product: the database allows one, and two lines for the
      // same product usually mean a mistake. Say how to fix it rather than
      // guessing whether to add the quantities up.
      const times = new Map<string, { name: string; count: number }>();
      for (const line of lines) {
        const key = line.product.toLowerCase();
        const entry = times.get(key) ?? { name: line.product, count: 0 };
        times.set(key, { ...entry, count: entry.count + 1 });
      }
      const repeated = [...times.values()].filter((entry) => entry.count > 1).map((entry) => `'${entry.name}'`);
      if (repeated.length > 0) {
        return toolError(
          `${repeated.join(", ")} appear(s) more than once. Give each product once, with the total quantity. ` +
            "Nothing was saved.",
        );
      }

      const envelope = tenantEnvelope(tenant);
      let placed: PlacedOrder;
      try {
        // The company comes from the tenant context (the verified token), never from the request.
        // Step 15: the events the order causes are written in the same transaction.
        placed = await forTenant(tenant, (db) => placeOrder(db, envelope, { customer, orderDate: order_date ?? null, lines }), { write: true });
      } catch (error) {
        // A check failed and the transaction was rolled back: say why, and that nothing was written.
        if (error instanceof OrderRejected) return toolError(`${error.message} Nothing was saved.`);
        // Something we didn't expect (Neon unreachable, a timeout). The
        // transaction was rolled back, so it is safe to try once more.
        return databaseFailed("create_order", error, "Nothing was saved. It's safe to try the same order again in a moment.");
      }

      // Saved. Only now ask for its events to be sent; that never fails the order.
      const { order, events } = placed;
      if (events > 0) await publishEvents(envelope);

      const text =
        `Created order ${order.order_id} for ${order.customer} (${order.city}) dated ${order.order_date}: ` +
        `${order.units} units, ${order.total} PKR.\n\n${markdownTable(order.lines)}`;
      return { content: [{ type: "text", text }], structuredContent: order };
    },
  );
}
