import { type McpServer, ProtocolError, ProtocolErrorCode, type ServerCapabilities } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import * as z from "zod";
import { forTenant } from "../db/client";
import { logSafely } from "../db/safe-error";
import { userState } from "../state/user-state-stub";
import { VERIFIED_FOR_MS } from "../state/subscriptions";
import type { TenantContext } from "../tenant/context";
import { tenantEnvelope } from "../tenant/keys";
import { allowedHosts, checkCallbackUrl } from "./callback-url";
import { describeEvents, type EventName, EVENTS } from "./definitions";
import { callbackErrorCode, followsDraft } from "./dialect";
import { encodeCursor, readAfter, startingPoint } from "./history";
import { publishEvents } from "./queue";
import { secretBytes, verifyCallback } from "./webhook";

// The MCP Events extension (step 15): how a client finds out what events there
// are, subscribes by webhook, or polls.
// https://modelcontextprotocol.io/extensions/events/overview
//
// Whose events these are always comes from the tenant context. No method takes
// a company or a user, and neither a cursor nor a subscription ID opens
// anything: a cursor is only a place in the caller's own company's series, and
// a subscription is looked up in the caller's own UserState object.
//
// SDK 2.4.0 has no server support for this extension, so the messages are
// built here, as for tasks (src/reports/tasks.ts).

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

/** Polls read D1 and Neon, and nothing here is urgent to the second. */
const NEXT_POLL_MS = 60_000;
const DEFAULT_EVENTS = 20;
const MAX_EVENTS = 100;
/** A subscription lasts a day unless renewed, so one its client has forgotten stops by itself. */
const MAX_TTL_MS = 24 * 60 * 60 * 1000;
const MIN_TTL_MS = 5 * 60 * 1000;

/** The extension's own error numbers (the callback's is in dialect.ts). */
const NOT_FOUND = -32023;
const RESOURCE_EXHAUSTED = -32025;
const UNSUPPORTED = -32026;

const invalid = (message: string) => new ProtocolError(ProtocolErrorCode.InvalidParams, message);

// ---- What clients send ----

const Target = { name: z.string().max(100), arguments: z.record(z.string(), z.unknown()).default({}) };
const Resume = { cursor: z.string().max(100).nullish(), maxAgeMs: z.number().int().min(0).optional() };

const ListParams = z.object({ cursor: z.string().nullish() });
const PollParams = z.object({ ...Target, ...Resume, maxEvents: z.number().int().min(1).optional() });
const SubscribeParams = z.object({
  ...Target,
  ...Resume,
  delivery: z.object({ mode: z.string(), url: z.string().max(2048).default(""), secret: z.string().max(200).default("") }),
  ttlMs: z.number().int().min(0).nullish(),
});
const UnsubscribeParams = z.object({ ...Target, delivery: z.object({ url: z.string().max(2048) }) });

/** The event and its filters, checked against its definition. */
function checkTarget(params: { name: string; arguments: Record<string, unknown> }): { name: EventName; filters: { min_total?: number } } {
  if (!Object.hasOwn(EVENTS, params.name)) {
    throw new ProtocolError(NOT_FOUND, `There's no event called '${params.name}'. Call events/list for the ones there are.`, { kind: "event" });
  }
  const name = params.name as EventName;
  const filters = EVENTS[name].filters.safeParse(params.arguments);
  if (!filters.success) throw invalid(`The arguments don't fit ${name}: ${filters.error.issues[0]?.message ?? "invalid"}.`);
  return { name, filters: filters.data };
}

/**
 * The subscription's ID: the same person, company, event, filters and URL
 * always give the same one, so subscribing twice renews instead of doubling.
 */
export async function subscriptionId(tenant: Pick<TenantContext, "orgId" | "userId">, name: EventName, filters: object, url: string): Promise<string> {
  const sorted = Object.entries(filters).sort(([a], [b]) => (a < b ? -1 : 1));
  const key = new TextEncoder().encode(JSON.stringify([tenant.orgId, tenant.userId, name, sorted, url]));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", key));
  return `sub_${[...hash.slice(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

// ---- The methods ----

async function poll(tenant: TenantContext, params: z.infer<typeof PollParams>) {
  const { name, filters } = checkTarget(params);
  const limit = Math.min(params.maxEvents ?? DEFAULT_EVENTS, MAX_EVENTS);
  const page = await forTenant(tenant, (db) =>
    readAfter(db, tenant.orgId, params.cursor, { limit, name, minTotal: filters.min_total }, params.maxAgeMs),
  );
  const { cursor, truncated, hasMore } = page;
  return { events: page.events.map(({ seq: _seq, ...event }) => event), cursor, truncated, hasMore, nextPollMs: NEXT_POLL_MS };
}

async function subscribe(tenant: TenantContext, params: z.infer<typeof SubscribeParams>) {
  const { name, filters } = checkTarget(params);
  const { delivery } = params;
  if (delivery.mode !== "webhook") {
    throw new ProtocolError(UNSUPPORTED, "events/subscribe only supports webhook delivery here. Use events/poll to poll.", { feature: "delivery" });
  }
  const checked = checkCallbackUrl(delivery.url, allowedHosts(env.EVENT_CALLBACK_HOSTS));
  if (!checked.ok) {
    // The host only, never the path, which can hold a token. It's how an
    // operator learns what to consider adding to EVENT_CALLBACK_HOSTS.
    console.warn({ event: "events.callback_refused", orgId: tenant.orgId, host: URL.parse(delivery.url)?.hostname ?? null, reason: checked.reason });
    throw invalid(checked.reason);
  }
  if (!secretBytes(delivery.secret)) throw invalid('delivery.secret must be "whsec_" followed by the base64 of 24 to 64 random bytes.');

  const state = userState(tenant);
  const envelope = tenantEnvelope(tenant);
  // Subscribing makes us call a URL, so it counts as a write (step 11).
  const slot = await state.takeWriteSlot(envelope);
  if (!slot.ok) throw new ProtocolError(RESOURCE_EXHAUSTED, "Too many changes in the last minute. Try again in a minute.", { limit: "writes" });

  const url = checked.url.href;
  const id = await subscriptionId(tenant, name, filters, url);
  const draft = followsDraft(tenant.clientId, url);
  const now = Date.now();

  let verifiedAt = await state.callbackVerifiedAt(envelope, url);
  if (verifiedAt === null || verifiedAt + VERIFIED_FOR_MS < now) {
    const failed = await verifyCallback({ url: checked.url, secret: delivery.secret, subscriptionId: id });
    if (failed) throw new ProtocolError(callbackErrorCode(draft), "The callback URL didn't pass verification.", { reason: failed });
    verifiedAt = now;
  }

  const { after, truncated } = await forTenant(tenant, (db) => startingPoint(db, tenant.orgId, params.cursor, params.maxAgeMs));
  // A client may ask for no expiry (ttlMs: null). It gets a day like the rest, which the extension allows.
  const expiresAt = now + Math.min(Math.max(params.ttlMs ?? MAX_TTL_MS, MIN_TTL_MS), MAX_TTL_MS);
  const saved = await state.subscribe(envelope, { id, name, filters, url, secret: delivery.secret, draft, verifiedAt, expiresAt, start: after });
  if (!saved.ok) throw new ProtocolError(RESOURCE_EXHAUSTED, saved.reason, { limit: "subscriptions" });

  // Sends what the cursor says the client missed, and anything that happened
  // between reading the starting point and saving the subscription.
  await publishEvents(envelope);
  return { id, refreshBefore: new Date(expiresAt).toISOString(), cursor: encodeCursor(saved.cursor), truncated };
}

async function unsubscribe(tenant: TenantContext, params: z.infer<typeof UnsubscribeParams>) {
  const { name, filters } = checkTarget(params);
  const url = URL.parse(params.delivery.url)?.href ?? "";
  const removed = await userState(tenant).unsubscribe(tenantEnvelope(tenant), await subscriptionId(tenant, name, filters, url));
  if (!removed && !followsDraft(tenant.clientId, url)) throw new ProtocolError(NOT_FOUND, "There's no such subscription.", { kind: "subscription" });
  return {};
}

/** Declares the extension and answers its methods for the caller in `tenant`. Call it once per McpServer, before it connects. */
export function registerEvents(mcp: McpServer, tenant: TenantContext): void {
  const { server } = mcp;
  server.registerCapabilities({
    extensions: { [EVENTS_EXTENSION]: {} },
    // The draft's place for it, which ChatGPT reads (dialect.ts). The SDK's type doesn't know it.
    events: {},
  } as ServerCapabilities);

  /** Errors meant for the client go through; anything else is logged and told plainly. */
  const answer = async <T>(method: string, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ProtocolError) throw error;
      logSafely(`${method} failed`, error);
      throw new ProtocolError(ProtocolErrorCode.InternalError, "That didn't work just now. It's safe to try again in a moment.");
    }
  };

  server.setRequestHandler("events/list", { params: ListParams }, async () => ({ events: describeEvents() }));
  server.setRequestHandler("events/poll", { params: PollParams }, (params) => answer("events/poll", () => poll(tenant, params)));
  server.setRequestHandler("events/subscribe", { params: SubscribeParams }, (params) => answer("events/subscribe", () => subscribe(tenant, params)));
  server.setRequestHandler("events/unsubscribe", { params: UnsubscribeParams }, (params) => answer("events/unsubscribe", () => unsubscribe(tenant, params)));
}
