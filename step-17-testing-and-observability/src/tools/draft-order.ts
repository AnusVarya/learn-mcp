import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { forTenant } from "../db/client";
import { logSafely } from "../db/safe-error";
import { publishEvents } from "../events/queue";
import { OrderRejected } from "../sales/create-order";
import { type PlacedOrder, placeOrder } from "../sales/place-order";
import { markdownTable } from "../sales/results";
import { type Draft, DRAFT_TTL_MS, DraftLine, MAX_DRAFT_LINES, MAX_DRAFT_QUANTITY } from "../state/draft";
import { userState } from "../state/user-state-stub";
import type { TenantContext } from "../tenant/context";
import { tenantEnvelope } from "../tenant/keys";
import { CreateOrderOutput } from "./create-order";
import { databaseFailed, toolError } from "./errors";
import { checkWriteLimit } from "./rate-limit";
import { CONFIRMATION_NOTE, ConfirmationArgs, requireConfirmation } from "../confirm/confirm";

// Step 11: a draft order the user builds over several messages, kept in their
// own UserState Durable Object (org:<orgId>:user:<userId>, from the verified
// token, never from the arguments). Nothing reaches Neon until submit_draft,
// which creates the order with the same placeOrder function and transaction
// as create_order, then clears the draft only after the order is saved.

const DraftOutput = z.object({
  customer: z.string().nullable().describe("The customer as the user gave it; checked when the draft is submitted."),
  order_date: z.string().nullable().describe("YYYY-MM-DD, or null for the day it's submitted."),
  lines: z.array(z.object({ product: z.string(), quantity: z.number().int() })),
  products: z.number().int(),
  units: z.number().int(),
  updated_at: z.string().nullable().describe("When the draft last changed (UTC)."),
  expires_at: z.string().nullable().describe("When the draft is cleared if nobody changes it again: 24 hours after the last change (UTC)."),
});
type DraftOutput = z.infer<typeof DraftOutput>;

const AddToDraftInput = z.strictObject({
  customer: z
    .string()
    .trim()
    .min(1)
    .max(254)
    .optional()
    .describe("The customer's exact name or email. Give it once; a new one replaces the old. Leave out to keep it."),
  order_date: z.iso.date().max(10).optional().describe("The order's date (YYYY-MM-DD), today or earlier. Leave out for the day it's submitted."),
  lines: z
    .array(
      z.strictObject({
        product: DraftLine.shape.product.describe("The product's exact name (any case)."),
        quantity: DraftLine.shape.quantity.describe(`Whole units to add, 1 to ${MAX_DRAFT_QUANTITY}.`),
      }),
    )
    .max(MAX_DRAFT_LINES)
    .default([])
    .describe("Products to add. A product already in the draft gets this many more units. May be empty when only setting the customer or date."),
});

/** The draft as tools return it. */
function present(draft: Draft | null): DraftOutput {
  const lines = draft?.lines ?? [];
  return {
    customer: draft?.customer ?? null,
    order_date: draft?.order_date ?? null,
    lines,
    products: lines.length,
    units: lines.reduce((n, line) => n + line.quantity, 0),
    updated_at: draft ? new Date(draft.updatedAt).toISOString() : null,
    expires_at: draft ? new Date(draft.updatedAt + DRAFT_TTL_MS).toISOString() : null,
  };
}

function describe(draft: DraftOutput): string {
  if (draft.products === 0 && !draft.customer) return "The draft order is empty.";
  const who = draft.customer ? `for ${draft.customer}` : "with no customer yet";
  const when = draft.order_date ? `, dated ${draft.order_date}` : "";
  const list = draft.lines.map((line) => `- ${line.quantity} × ${line.product}`).join("\n");
  const expiry = draft.expires_at ? ` If nobody changes it, it's cleared at ${draft.expires_at.slice(0, 16).replace("T", " ")} UTC.` : "";
  return (
    `Draft order ${who}${when}: ${draft.products} product(s), ${draft.units} units. Prices are fixed when it's submitted.${expiry}` +
    (list ? `\n\n${list}` : "")
  );
}

/** The UserState object couldn't be reached (rare): say nothing changed, and that a retry is safe. */
function stateFailed(tool: string, error: unknown) {
  logSafely(`${tool} failed`, error);
  return toolError("The draft order couldn't be reached just now. Nothing was changed. It's safe to try again in a moment.");
}

export function registerDraftOrderTools(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to the draft order",
      description:
        "Adds products to the user's draft order, which is kept between messages until they submit it, and " +
        "can also set its customer and date. Use it when the user builds an order bit by bit; when they give " +
        "the whole order at once, use open_order_form or create_order instead. Quantities add up: adding 2 of " +
        "a product already in the draft makes it 2 more. Nothing is ordered and no prices are checked until " +
        "submit_draft. Each user has one draft in this company, cleared after 24 hours with no changes.",
      inputSchema: AddToDraftInput,
      outputSchema: DraftOutput,
      annotations: {
        title: "Add to the draft order",
        readOnlyHint: false, // it changes the draft
        destructiveHint: false, // it only adds; nothing is removed
        idempotentHint: false, // adding the same line twice doubles it
        openWorldHint: false, // only this user's own draft
      },
    },
    async ({ customer, order_date, lines }) => {
      // The per-user write limit, before anything else (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (!customer && !order_date && lines.length === 0) {
        return toolError("Give at least one product, a customer or a date to add to the draft. Nothing was changed.");
      }
      try {
        const result = await userState(tenant).addToDraft(tenantEnvelope(tenant), { customer, order_date, lines });
        if (!result.ok) return toolError(result.reason);
        const draft = present(result.draft);
        return { content: [{ type: "text", text: describe(draft) }], structuredContent: draft };
      } catch (error) {
        return stateFailed("add_to_draft", error);
      }
    },
  );

  server.registerTool(
    "view_draft",
    {
      title: "View the draft order",
      description:
        "Shows the user's draft order: its customer, date, products and quantities, as add_to_draft left it. " +
        "Prices aren't shown, because they're fixed only when the draft is submitted. An empty draft means " +
        "there's nothing in progress (or the last one was submitted).",
      inputSchema: z.strictObject({}),
      outputSchema: DraftOutput,
      annotations: { title: "View the draft order", readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const result = await userState(tenant).viewDraft(tenantEnvelope(tenant));
        if (!result.ok) return toolError(result.reason);
        const draft = present(result.draft);
        const last = !result.draft && result.lastOrder ? ` The last draft became order ${result.lastOrder.orderId}.` : "";
        return { content: [{ type: "text", text: describe(draft) + last }], structuredContent: draft };
      } catch (error) {
        return stateFailed("view_draft", error);
      }
    },
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear the draft order",
      description:
        "Throws away the user's draft order: its customer, date and every product. Orders already created " +
        "aren't touched. Use it when the user wants to start again or no longer wants the order; it can't be undone." + CONFIRMATION_NOTE,
      inputSchema: z.strictObject(ConfirmationArgs),
      outputSchema: z.object({ cleared: z.boolean().describe("False when there was no draft to clear.") }),
      annotations: {
        title: "Clear the draft order",
        readOnlyHint: false,
        destructiveHint: true, // the draft is gone for good
        idempotentHint: true, // clearing twice leaves the same empty draft
        openWorldHint: false,
      },
    },
    async (args, ctx) => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      try {
        // Step 16: there's something to lose only if there's a draft; then the person confirms by typing CLEAR.
        const current = await userState(tenant).viewDraft(tenantEnvelope(tenant));
        if (!current.ok) return toolError(current.reason);
        if (current.draft) {
          const products = current.draft.lines.length;
          const confirm = await requireConfirmation(ctx, tenant, {
            tool: "clear_draft",
            args,
            summary: `This throws away your draft order${current.draft.customer ? ` for ${current.draft.customer}` : ""}, with ${products} product${products === 1 ? "" : "s"} on it. It can't be undone. Orders already created aren't touched.`,
            typeToConfirm: "CLEAR",
          });
          if (confirm) return confirm;
        }
        const result = await userState(tenant).clearDraft(tenantEnvelope(tenant));
        if (!result.ok) return toolError(result.reason);
        const text = result.cleared ? "The draft order was cleared." : "There was no draft order to clear.";
        return { content: [{ type: "text", text }], structuredContent: { cleared: result.cleared } };
      } catch (error) {
        return stateFailed("clear_draft", error);
      }
    },
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit the draft order",
      description:
        "Creates a real order from the user's draft order, at today's list prices, and returns it with its " +
        "order number and total; the draft is then cleared. Call it only when the user says the draft is " +
        "ready. It checks the customer and every product the way create_order does; if one is wrong, nothing " +
        "is saved and the draft is kept. Don't call it again after a success: that draft is already an order. " +
        "Money is in Pakistani rupees (PKR).",
      inputSchema: z.strictObject({}),
      outputSchema: CreateOrderOutput,
      annotations: {
        title: "Submit the draft order",
        readOnlyHint: false, // it writes an order
        destructiveHint: false, // it adds an order; the draft it uses up is the point of the call
        idempotentHint: false, // each draft submitted makes a new order
        openWorldHint: false,
      },
    },
    async () => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      const stub = userState(tenant);
      const envelope = tenantEnvelope(tenant);

      // 1. Lock the draft, so a second submit_draft at the same time is refused.
      let begin;
      try {
        begin = await stub.beginSubmit(envelope);
      } catch (error) {
        return stateFailed("submit_draft", error);
      }
      if (!begin.ok) return toolError(begin.reason);
      const { token, draft } = begin;

      // 2. Create the order in Neon: the same checks and transaction as create_order.
      // The draft already holds each product once (add_to_draft adds repeats up).
      let placed: PlacedOrder;
      try {
        // The company comes from the tenant context (the verified token), never from the draft or the request.
        placed = await forTenant(
          tenant,
          (db) => placeOrder(db, envelope, { customer: draft.customer ?? "", orderDate: draft.order_date, lines: draft.lines }),
          { write: true },
        );
      } catch (error) {
        // Not saved: unlock the draft and keep it. If even the unlock fails,
        // the lock expires by itself in two minutes.
        await stub.abortSubmit(envelope, token).catch((unlockError: unknown) => logSafely("submit_draft unlock failed", unlockError));
        if (error instanceof OrderRejected) {
          return toolError(
            `${error.message} Nothing was saved, and the draft is kept. Fix it with add_to_draft (a new customer ` +
              "replaces the old), or clear_draft and start again, then submit again.",
          );
        }
        return databaseFailed("submit_draft", error, "Nothing was saved, and the draft is kept. It's safe to call submit_draft again in a moment.");
      }

      // Saved. Ask for its events to be sent (step 15); that never fails the order.
      const { order, events } = placed;
      if (events > 0) await publishEvents(envelope);

      // 3. Only now clear the draft.
      const text =
        `Created order ${order.order_id} for ${order.customer} (${order.city}) dated ${order.order_date}: ` +
        `${order.units} units, ${order.total} PKR.\n\n${markdownTable(order.lines)}`;
      try {
        await stub.finishSubmit(envelope, token, order.order_id);
      } catch (error) {
        // The order exists, so this is still a success, but the draft wasn't
        // cleared: say so, so the model doesn't submit it a second time.
        logSafely("submit_draft clear failed", error);
        return {
          content: [
            {
              type: "text",
              text: `${text}\n\nThe order was saved, but the draft couldn't be cleared. Don't submit it again; call clear_draft instead.`,
            },
          ],
          structuredContent: order,
        };
      }
      return { content: [{ type: "text", text: `${text}\n\nThe draft order was cleared.` }], structuredContent: order };
    },
  );
}
