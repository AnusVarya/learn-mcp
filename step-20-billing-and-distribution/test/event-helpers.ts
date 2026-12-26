import { createMessageBatch, createExecutionContext, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { vi } from "vitest";
import { forTenant } from "../src/db/client";
import { EventMessage } from "../src/events/messages";
import { type NewEvent, recordEvent } from "../src/events/outbox";
import worker from "../src/index";
import { SHARED_DATABASE } from "../src/tenant/databases";
import type { Company } from "./report-helpers";

// Shared by the event tests (step 15).

/** On the tests' EVENT_CALLBACK_HOSTS (vitest.config.ts). */
export const HOOK = "https://hooks.example.test/in/1";
export const SECRET = `whsec_${btoa("a test secret of 32 bytes, more.")}`;

export type Received = { url: string; headers: Headers; text: string; body: Record<string, unknown> };
export type Endpoint = {
  /** Every POST that reached a callback URL, except verifications. */
  received: Received[];
  verifications: Received[];
  /** What the endpoint answers to an event: a status, or a function that may throw or take its time. */
  reply: () => Response | Promise<Response>;
  /** What it answers to a verification. */
  echo: (challenge: string) => Response;
  /** The addresses DNS gives for every host. */
  addresses: string[];
};

/**
 * Stands in for the internet: fetch() is the only way out of a Worker, and its
 * DNS lookups go through it too. Any other address is an error, so no test can reach the real one.
 */
export function fakeInternet(): Endpoint {
  const endpoint: Endpoint = {
    received: [],
    verifications: [],
    reply: () => new Response(null, { status: 202 }),
    echo: (challenge) => Response.json({ challenge }),
    addresses: ["93.184.216.34"],
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "cloudflare-dns.com") {
      const type = url.searchParams.get("type") === "AAAA" ? 28 : 1;
      const found = endpoint.addresses.filter((a) => a.includes(":") === (type === 28));
      const name = url.searchParams.get("name");
      return Response.json({ Status: 0, Question: [{ name, type }], ...(found.length ? { Answer: found.map((data) => ({ name, type, TTL: 60, data })) } : {}) });
    }
    if (!url.hostname.startsWith("hooks.")) throw new Error(`A test tried to reach ${url.href}`);
    if (init?.redirect !== "manual") throw new Error("A webhook must never follow redirects.");
    const text = String(init.body);
    const request = { url: url.href, headers: new Headers(init.headers), text, body: JSON.parse(text) as Record<string, unknown> };
    if (request.body.type === "verification") {
      endpoint.verifications.push(request);
      return endpoint.echo(String(request.body.challenge));
    }
    endpoint.received.push(request);
    return endpoint.reply();
  });
  return endpoint;
}

/** Keeps every message sent to the events queue, instead of letting it be delivered. */
export function captureQueue(): EventMessage[] {
  const sent: EventMessage[] = [];
  vi.spyOn(env.SALES_EVENTS, "sendBatch").mockImplementation(async (batch) => {
    for (const { body } of batch) sent.push(EventMessage.parse(body));
    return { metadata: { metrics: { backlogCount: sent.length, backlogBytes: 0 } } };
  });
  return sent;
}

/** Gives messages to the Worker's queue() as one batch, and returns what it acked and retried. */
export async function deliverBatch(queue: string, bodies: unknown[], attempts = 1) {
  const batch = createMessageBatch(
    queue,
    bodies.map((body) => ({ id: crypto.randomUUID(), timestamp: new Date(), attempts, body })),
  );
  await worker.queue(batch);
  const result = await getQueueResult(batch, createExecutionContext());
  return { acked: result.explicitAcks.length, retried: result.retryMessages.length };
}

const databaseOf = (company: Company) => (company.database === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : SHARED_DATABASE);

/** Records an event for the company as an order would, without the order. One at a time: there's no order lock here. */
export const record = (company: Company, event: NewEvent) =>
  forTenant(
    { orgId: company.orgId, database: databaseOf(company) },
    (db) => recordEvent(db, { orgId: company.orgId, userId: "the-seller", requestId: "test" }, event),
    { write: true },
  );

/** An order.created event with the next made-up order number. */
let orders = 70_000;
export const orderEvent = (total: number, customer_name = "Gulshan Mart"): NewEvent => {
  const order_id = `SO-${++orders}`;
  return { name: "order.created", subject: order_id, data: { order_id, order_date: "2026-12-17", customer_name, total } };
};
