import type { Client as McpClient } from "@modelcontextprotocol/client";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { copyDemoCompany } from "../scripts/seed-demo";
import { forTenant } from "../src/db/client";
import type { EventMessage } from "../src/events/messages";
import { hasUnpublished } from "../src/events/outbox";
import { ORDER_IMPORTS_QUEUE } from "../src/imports/queue";
import { placeOrder } from "../src/sales/place-order";
import { tenantEnvelope } from "../src/tenant/keys";
import { captureQueue, deliverBatch } from "./event-helpers";
import { connect } from "./helpers";
import { asOwnerFor, inRolledBackTransaction, setTenant, sqlErrorCode } from "./pg";
import { addMember, type Company } from "./report-helpers";

// The outbox (step 15): orders and the events they cause, in one transaction.

const run = crypto.randomUUID().slice(0, 8);
let count = 0;
let queue: EventMessage[];
beforeEach(() => {
  queue = captureQueue();
});
afterEach(() => vi.restoreAllMocks());

const clients: McpClient[] = [];
afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
});

type EventRow = { seq: string; name: string; subject: string; data: Record<string, unknown>; user_id: string; request_id: string; published_at: Date | null };
const eventsOf = (company: Company) =>
  asOwnerFor(
    company.orgId,
    async (db) =>
      (
        await db.query<EventRow>("SELECT seq::text, name, subject, data, user_id, request_id, published_at FROM public.events AS e WHERE org_id = $1 ORDER BY e.seq", [
          company.orgId,
        ])
      ).rows,
    company.database,
  );
const ordersOf = (company: Company) =>
  asOwnerFor(company.orgId, async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [company.orgId])).rows[0]!.n);

/**
 * A company with the demo catalog and customers but no orders, so each test
 * decides what this month's sales are. Saffron costs `price` each.
 */
async function newCompany({ target, currency, price = 100 }: { target?: number; currency?: string; price?: number } = {}) {
  const company: Company = { orgId: `outbox-${run}-${++count}`, tier: "shared", database: "shared" };
  await asOwnerFor(company.orgId, async (db) => {
    await copyDemoCompany(db, company.orgId);
    await db.query("DELETE FROM orders WHERE org_id = $1", [company.orgId]); // and their lines, by cascade
    await db.query("UPDATE products SET list_price = $2 WHERE org_id = $1 AND name = 'Saffron 1g'", [company.orgId, price]);
    if (target !== undefined) {
      await db.query("INSERT INTO tenant_playbook (org_id, monthly_revenue_target, updated_by) VALUES ($1, $2, 'test')", [company.orgId, target]);
    }
    if (currency) {
      await db.query(
        "INSERT INTO tenant_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, $2, 7, 1, 'test')",
        [company.orgId, currency],
      );
    }
  });
  const who = await addMember(company, "admin");
  const client = await connect(who);
  clients.push(client);
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as { isError?: boolean; structuredContent?: Record<string, unknown> };
  const order = async (quantity: number, order_date?: string) => {
    const result = await call("create_order", { customer: "Gulshan Mart", order_date, lines: [{ product: "Saffron 1g", quantity }] });
    expect(result.isError).toBeFalsy();
    return result.structuredContent!;
  };
  return { company, who, call, order };
}
const names = async (company: Company) => (await eventsOf(company)).map((e) => e.name);
const THRESHOLD = "sales.threshold_reached";

describe("order.created", () => {
  it("is written with the order, under the tenant envelope, and its publish is queued", async () => {
    const { company, who, order } = await newCompany();
    const created = await order(3);
    const [event, ...others] = await eventsOf(company);
    expect(others).toEqual([]);
    expect(event).toMatchObject({
      seq: "1",
      name: "order.created",
      subject: created.order_id,
      user_id: who.userId,
      data: { order_id: created.order_id, order_date: created.order_date, customer_name: "Gulshan Mart", total: 300 },
      published_at: null,
    });
    expect(Object.keys(event!.data).sort()).toEqual(["customer_name", "order_date", "order_id", "total"]);
    expect(queue).toEqual([{ v: 1, kind: "publish", tenant: { orgId: company.orgId, userId: who.userId, requestId: event!.request_id } }]);
  });

  it("is written by submit_draft too", async () => {
    const { company, call } = await newCompany();
    await call("add_to_draft", { customer: "Gulshan Mart", lines: [{ product: "Saffron 1g", quantity: 1 }] });
    expect((await call("submit_draft")).isError).toBeFalsy();
    expect(await names(company)).toEqual(["order.created"]);
    expect(queue).toHaveLength(1);
  });

  it("is never written or sent for an order that was refused or rolled back", async () => {
    const { company, who, call } = await newCompany({ target: 1 });
    expect((await call("create_order", { customer: "Nobody Traders", lines: [{ product: "Saffron 1g", quantity: 1 }] })).isError).toBe(true);
    // Everything worked, events included, and then the transaction failed.
    await expect(
      forTenant(
        who,
        async (db) => {
          const placed = await placeOrder(db, tenantEnvelope(who), { customer: "Gulshan Mart", orderDate: null, lines: [{ product: "Saffron 1g", quantity: 1 }] });
          expect(placed.events).toBe(2);
          throw new Error("the last step failed");
        },
        { write: true },
      ),
    ).rejects.toThrow("the last step failed");
    expect(await eventsOf(company)).toEqual([]);
    expect(await ordersOf(company)).toBe(0);
    expect(queue).toEqual([]);
  });

  it("doesn't make the order fail when the queue is down", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { company, who, order } = await newCompany();
    vi.mocked(env.SALES_EVENTS.sendBatch).mockRejectedValueOnce(new Error("Queues is unavailable"));
    await order(1);
    expect(await names(company)).toEqual(["order.created"]);
    expect(await forTenant(who, (db) => hasUnpublished(db, company.orgId))).toBe(true); // the sweep will find it
  });

  it("numbers events 1, 2, 3 with no gaps, even for orders placed at the same moment", async () => {
    const { company, order } = await newCompany();
    await Promise.all([order(1), order(1), order(1), order(1)]);
    expect((await eventsOf(company)).map((e) => e.seq)).toEqual(["1", "2", "3", "4"]);
  });
});

describe("sales.threshold_reached", () => {
  it("is written by the order that reaches the target, once", async () => {
    const { company, order } = await newCompany({ target: 1000 });
    const { order_date } = await order(9); // 900
    expect(await names(company)).toEqual(["order.created"]);
    await order(1); // exactly 1,000
    await order(5); // already past it
    const reached = (await eventsOf(company)).filter((e) => e.name === THRESHOLD);
    expect(reached).toHaveLength(1);
    const month = String(order_date).slice(0, 7);
    expect(reached[0]).toMatchObject({ subject: `${month}:1000`, data: { month, total: 1000, threshold: 1000 } });
  });

  it("is written once when the two orders that could reach it arrive together", async () => {
    const { company, order } = await newCompany({ target: 1000 });
    await order(5);
    await Promise.all([order(6), order(6)]);
    expect((await names(company)).filter((n) => n === THRESHOLD)).toHaveLength(1);
  });

  it("is written again for a higher target, but not because the target was lowered", async () => {
    const { company, call, order } = await newCompany({ target: 1000 });
    const setTarget = (monthly_revenue_target: number | null) => call("update_company_playbook", { monthly_revenue_target });
    await order(10); // 1,000: reached
    await setTarget(500);
    await order(1); // 1,100: it was past 500 already
    expect((await names(company)).filter((n) => n === THRESHOLD)).toHaveLength(1);
    await setTarget(2000);
    await order(9); // 2,000
    expect((await eventsOf(company)).filter((e) => e.name === THRESHOLD).map((e) => e.data.threshold)).toEqual([1000, 2000]);
  });

  it("isn't written without a target, for an order dated in another month, or when the target isn't in rupees", async () => {
    const none = await newCompany();
    await none.order(50);
    const past = await newCompany({ target: 1000 });
    await past.order(50, "2026-01-15");
    const dirhams = await newCompany({ target: 1000, currency: "AED" });
    await dirhams.order(50);
    for (const { company } of [none, past, dirhams]) expect(await names(company)).toEqual(["order.created"]);
    const rupees = await newCompany({ target: 1000, currency: "PKR" });
    await rupees.order(50);
    expect(await names(rupees.company)).toEqual(["order.created", THRESHOLD]);
  });

  it("is written when a bulk import reaches the target, with no order.created for its orders", async () => {
    const { company, call } = await newCompany({ target: 1000 });
    const imports: unknown[] = [];
    vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (batch) => {
      for (const { body } of batch) imports.push(body);
      return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
    });
    const rows = [6, 6, 6].map((quantity, i) => `R-${i},Gulshan Mart,,Saffron 1g,${quantity}`);
    expect((await call("bulk_import_orders", { csv: ["order_ref,customer,order_date,product,quantity", ...rows].join("\n") })).isError).toBeFalsy();
    await deliverBatch(ORDER_IMPORTS_QUEUE, imports);
    expect(await ordersOf(company)).toBe(3);
    expect(await names(company)).toEqual([THRESHOLD]);
    expect(queue).toHaveLength(1);
  });
});

describe("what the connector may do with the outbox", () => {
  let company: Company;
  beforeAll(async () => {
    queue = captureQueue();
    const made = await newCompany();
    company = made.company;
    await made.order(1);
  });

  it("mark an event published, but never change what it says or delete it", async () => {
    const codes = await inRolledBackTransaction(async (db) => {
      await setTenant(db, company.orgId);
      return [
        await sqlErrorCode(db, "UPDATE events SET published_at = now() WHERE org_id = $1", [company.orgId]),
        await sqlErrorCode(db, "UPDATE events SET data = '{}' WHERE org_id = $1", [company.orgId]),
        await sqlErrorCode(db, "DELETE FROM events WHERE org_id = $1", [company.orgId]),
      ];
    }, "connector");
    expect(codes).toEqual([null, "42501", "42501"]);
  });

  it("neither read another company's events nor write one for it", async () => {
    const result = await inRolledBackTransaction(async (db) => {
      await setTenant(db, "another-company");
      const { rows } = await db.query("SELECT 1 FROM events");
      const code = await sqlErrorCode(
        db,
        "INSERT INTO events (org_id, seq, name, subject, data, user_id, request_id) VALUES ($1, 99, 'order.created', 'SO-LEAK', '{}', 'x', 'x')",
        [company.orgId],
      );
      return { rows: rows.length, code };
    }, "connector");
    expect(result).toEqual({ rows: 0, code: "42501" });
  });
});
