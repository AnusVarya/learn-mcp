import type { Client as McpClient } from "@modelcontextprotocol/client";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyDemoCompany } from "../scripts/seed-demo";
import { connect, tenant } from "./helpers";
import { asOwnerFor } from "./pg";

// The draft order tools (step 11), end to end: the draft lives in the user's
// UserState Durable Object, and submit_draft creates the order in Neon with
// create_order's own logic. Like test/create-order.test.ts, they write to a
// company of their own, a copy of the demo company made for this run.

const company = `drafts-test-${crypto.randomUUID().slice(0, 8)}`;

type ToolResult = { isError?: boolean; content?: unknown; structuredContent?: unknown };
const text = (result: ToolResult) =>
  (result.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("\n");

const asOwner = <T>(work: (db: Client) => Promise<T>) => asOwnerFor(company, work);
const orderCount = () =>
  asOwner(async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [company])).rows[0]?.n);

// Each test gets a person of its own in the company, so each starts with an empty draft.
const clients: McpClient[] = [];
const newUser = async () => {
  const client = await connect(tenant(`user-${crypto.randomUUID().slice(0, 8)}`, company, "member"));
  clients.push(client);
  return async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as ToolResult;
};

const lines = [
  { product: "Sunflower Oil 5L", quantity: 2 },
  { product: "basmati rice 5kg", quantity: 1 }, // any case
];

beforeAll(async () => {
  await asOwner((db) => copyDemoCompany(db, company));
});
afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
});

describe("draft order tools", () => {
  it("are annotated for what they do", async () => {
    await newUser();
    const { tools } = await clients[0]!.listTools();
    const hints = (name: string) => tools.find((t) => t.name === name)?.annotations;
    expect(hints("add_to_draft")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(hints("view_draft")).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    expect(hints("clear_draft")).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    expect(hints("submit_draft")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    // No tool takes a price, a company or a user: check every argument name,
    // including those inside the lines. (Not the whole schema text, which
    // starts with "$schema": "https://json-schema.org/...".)
    const argumentNames = (schema: unknown): string[] => {
      if (!schema || typeof schema !== "object") return [];
      const { properties, items } = schema as { properties?: Record<string, unknown>; items?: unknown };
      return [
        ...Object.entries(properties ?? {}).flatMap(([key, value]) => [key, ...argumentNames(value)]),
        ...argumentNames(items),
      ];
    };
    for (const name of ["add_to_draft", "view_draft", "clear_draft", "submit_draft"]) {
      const names = argumentNames(tools.find((t) => t.name === name)?.inputSchema);
      expect(names.filter((n) => /price|org|company|tenant|user/i.test(n)), name).toEqual([]);
    }
    // And it really sees the arguments, nested ones included.
    expect(argumentNames(tools.find((t) => t.name === "add_to_draft")?.inputSchema)).toEqual(
      expect.arrayContaining(["customer", "lines", "product", "quantity"]),
    );
  });

  it("builds a draft over several calls, then submits it as one order and clears it", async () => {
    const call = await newUser();
    const before = await orderCount();
    expect((await call("add_to_draft", { customer: "gulshan mart", lines: [lines[0]] })).isError).toBeFalsy();
    expect((await call("add_to_draft", { lines: [lines[1], { product: "Sunflower Oil 5L", quantity: 1 }] })).isError).toBeFalsy();
    // Nothing is in Neon yet.
    expect(await orderCount()).toBe(before);
    expect((await call("view_draft")).structuredContent).toMatchObject({
      customer: "gulshan mart",
      lines: [{ product: "Sunflower Oil 5L", quantity: 3 }, { product: "basmati rice 5kg", quantity: 1 }],
      products: 2,
      units: 4,
    });

    const submitted = await call("submit_draft");
    expect(submitted.isError).toBeFalsy();
    const order = submitted.structuredContent as { order_id: string; customer: string; lines: Array<{ product: string; quantity: number; unit_price: number }> };
    expect(order.customer).toBe("Gulshan Mart");
    // Today's list price, as create_order uses (3150.00, not the older 2950.00).
    expect(order.lines.find((l) => l.product === "Sunflower Oil 5L")).toMatchObject({ quantity: 3, unit_price: 3150 });
    expect(await orderCount()).toBe((before ?? 0) + 1);

    // The draft is gone, and submitting again makes no second order.
    expect((await call("view_draft")).structuredContent).toMatchObject({ products: 0, customer: null });
    const again = await call("submit_draft");
    expect(again.isError).toBe(true);
    expect(text(again)).toContain(order.order_id);
    expect(await orderCount()).toBe((before ?? 0) + 1);
  });

  it("keeps the draft and saves nothing when create_order's checks refuse it", async () => {
    const call = await newUser();
    const before = await orderCount();
    await call("add_to_draft", { customer: "Nobody At All", lines });
    const refused = await call("submit_draft");
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/No customer is called 'Nobody At All'.*Nothing was saved, and the draft is kept/s);
    expect(await orderCount()).toBe(before);
    // Still there, and unlocked: the customer can be fixed and the draft submitted.
    expect((await call("view_draft")).structuredContent).toMatchObject({ customer: "Nobody At All", products: 2 });
    await call("add_to_draft", { customer: "Gulshan Mart" });
    expect((await call("submit_draft")).isError).toBeFalsy();
    expect(await orderCount()).toBe((before ?? 0) + 1);
  });

  it("makes one order when submit_draft is called twice at the same moment", async () => {
    const call = await newUser();
    const before = await orderCount();
    await call("add_to_draft", { customer: "Gulshan Mart", lines });
    const both = await Promise.all([call("submit_draft"), call("submit_draft")]);
    expect(both.filter((r) => !r.isError)).toHaveLength(1);
    expect(await orderCount()).toBe((before ?? 0) + 1);
  });

  it("clears a draft, and says so when there's nothing to clear", async () => {
    const call = await newUser();
    await call("add_to_draft", { customer: "Gulshan Mart", lines });
    expect((await call("clear_draft")).structuredContent).toEqual({ cleared: true });
    expect((await call("clear_draft")).structuredContent).toEqual({ cleared: false });
    expect((await call("view_draft")).structuredContent).toMatchObject({ products: 0 });
  });

  it("refuses an add_to_draft with nothing to add", async () => {
    const call = await newUser();
    const result = await call("add_to_draft", {});
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/at least one product/);
  });

  it("keeps each person's draft to themselves", async () => {
    const first = await newUser();
    const second = await newUser();
    await first("add_to_draft", { customer: "Gulshan Mart", lines });
    expect((await second("view_draft")).structuredContent).toMatchObject({ products: 0, customer: null });
  });
});
