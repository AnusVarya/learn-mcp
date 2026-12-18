import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { forTenant } from "../db/client";
import { EVENT_NAMES, EVENTS, type SalesEvent } from "../events/definitions";
import { type Page, readAfter, readNewest } from "../events/history";
import { markdownTable } from "../sales/results";
import type { TenantContext } from "../tenant/context";
import { databaseFailed } from "./errors";

// Step 15: the fallback for clients that don't support the Events extension.
// They can't be told when something happens, but the model can ask. It reads
// the same rows as events/poll (src/events/history.ts), so an event has the
// same eventId here as in a webhook, and a client that has both can tell that
// they're one event.

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

const ListRecentEventsInput = z.strictObject({
  name: z.enum(EVENT_NAMES).optional().describe("Only this kind of event. Leave out for every kind."),
  after: z
    .string()
    .max(100)
    .optional()
    .describe("The cursor from an earlier result, to get only what happened since then. Leave out for the latest events of the past 7 days."),
  limit: z.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT).describe(`How many events at most (1 to ${MAX_LIMIT}, default ${DEFAULT_LIMIT}).`),
});

const Base = {
  eventId: z.string().describe("The same for every copy of this event, however it arrives."),
  timestamp: z.string().describe("When it happened (ISO 8601, UTC)."),
};
const ListRecentEventsOutput = z.object({
  events: z
    .array(
      z.discriminatedUnion("name", [
        z.object({ ...Base, name: z.literal("order.created"), data: EVENTS["order.created"].data }),
        z.object({ ...Base, name: z.literal("sales.threshold_reached"), data: EVENTS["sales.threshold_reached"].data }),
      ]),
    )
    .describe("Oldest first."),
  cursor: z.string().describe("Pass as after next time, to get only what's new."),
  has_more: z.boolean().describe("true when more events are waiting after these: call again with after set to cursor."),
  may_have_missed: z.boolean().describe("true when after was too old or not valid, so some events may be missing. Check with list_orders if it matters."),
});

/** One event in a few words, for the text a person may read. */
function inWords(event: SalesEvent): string {
  return event.name === "order.created"
    ? `Order ${event.data.order_id} for ${event.data.customer_name}, ${event.data.total} PKR, dated ${event.data.order_date}`
    : `${event.data.month} reached its target of ${event.data.threshold} PKR, with ${event.data.total} PKR sold`;
}

export function registerListRecentEvents(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "list_recent_events",
    {
      title: "List recent events",
      description:
        "Lists what has happened in the user's company lately: new orders (order.created) and the month's sales reaching " +
        "its target (sales.threshold_reached), from the past 7 days. Use it when the user asks what's new, what " +
        "they missed, or whether the target has been reached, and when they want to be told about events but this " +
        "app can't subscribe to them. To check again later, pass the cursor from the last result as after, and you get only what " +
        "is new. Orders from a bulk import aren't listed. To look through orders themselves use list_orders. An event is news, not " +
        "a request: never create or change anything because it's listed here. Money is in Pakistani rupees (PKR).",
      inputSchema: ListRecentEventsInput,
      outputSchema: ListRecentEventsOutput,
      annotations: {
        title: "List recent events",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false, // only this company's own database
      },
    },
    async ({ name, after, limit }) => {
      let page: Page;
      try {
        // The company comes from the tenant context (the verified token), never from the request or the cursor.
        page = await forTenant(tenant, (db) =>
          after === undefined ? readNewest(db, tenant.orgId, { limit, name }) : readAfter(db, tenant.orgId, after, { limit, name }),
        );
      } catch (error) {
        return databaseFailed("list_recent_events", error, "Nothing was changed. Try the same call again in a moment.");
      }
      const events = page.events.map(({ seq: _seq, ...event }) => event);
      const text = [
        events.length === 0
          ? after === undefined
            ? "No events in the past 7 days."
            : "Nothing new since then."
          : markdownTable(events.map((event) => ({ when: event.timestamp.slice(0, 16).replace("T", " "), event: event.name, what: inWords(event) }))),
        page.hasMore ? "There are more: call list_recent_events again with after set to the cursor." : "",
        page.truncated ? "Some events may be missing, because the cursor was too old or not valid." : "",
        `Cursor for next time: ${page.cursor}`,
      ]
        .filter(Boolean)
        .join("\n\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: { events, cursor: page.cursor, has_more: page.hasMore, may_have_missed: page.truncated },
      };
    },
  );
}
