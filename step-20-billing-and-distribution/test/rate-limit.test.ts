import type { Client as McpClient } from "@modelcontextprotocol/client";
import { runInDurableObject } from "cloudflare:test";
import { afterAll, describe, expect, it } from "vitest";
import { WRITE_LIMIT, WRITE_WINDOW_MS } from "../src/state/rate-limit";
import { userState } from "../src/state/user-state-stub";
import { tenantEnvelope } from "../src/tenant/keys";
import { connect, tenant } from "./helpers";

// The per-user write limit (step 11): at most 20 write-tool calls per person
// per company per minute, counted in their UserState object. Every call over
// the limit is refused before the tool does anything, so none of these tests
// needs the database.

type ToolResult = { isError?: boolean; content?: unknown };
const text = (result: ToolResult) =>
  (result.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("\n");

// A new person per test, so each starts with every slot free. An admin, so a
// role check never hides whether the limit ran first.
const clients: McpClient[] = [];
const fresh = async () => {
  const who = tenant(`writer-${crypto.randomUUID().slice(0, 8)}`, "karachi-foods", "admin");
  // No automatic confirmation: every call here is one call, so the slots add up exactly.
  const client = await connect(who, { confirm: false });
  clients.push(client);
  const call = async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as ToolResult;
  return { who, client, call, stub: userState(who), envelope: tenantEnvelope(who) };
};
afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
});

/** Uses up all of a person's slots without calling any tool. */
const useAllSlots = async (stub: ReturnType<typeof userState>, envelope: ReturnType<typeof tenantEnvelope>) => {
  for (let i = 0; i < WRITE_LIMIT; i++) expect(await stub.takeWriteSlot(envelope)).toMatchObject({ ok: true });
};

/**
 * One valid call for every write tool (every tool not annotated readOnlyHint:
 * true). The first test checks this list against the server, so a new write
 * tool can't ship without the limit.
 */
const WRITE_CALLS: Record<string, Record<string, unknown>> = {
  create_order: { customer: "Gulshan Mart", lines: [{ product: "Sunflower Oil 5L", quantity: 1 }] },
  add_to_draft: { customer: "Gulshan Mart", lines: [{ product: "Sunflower Oil 5L", quantity: 1 }] },
  clear_draft: {},
  submit_draft: {},
  update_company_settings: { currency: "PKR" },
  upgrade_plan: { plan: "team" },
  invite_member: { email: "new.person@karachi-foods.pk" },
  remove_member: { email: "someone@karachi-foods.pk" },
  add_policy_document: { document_id: "returns", text: "# Returns\n\n1. Returns within 7 days." },
  update_company_playbook: { product_terms: ["Payment within 30 days"] },
  bulk_import_orders: { csv: "order_ref,customer,order_date,product,quantity\nR-1,Gulshan Mart,,Sunflower Oil 5L,1\n" },
  start_sales_report: {},
  generate_sales_report: {},
  confirm_sales_report: { run_id: "00000000-0000-4000-8000-000000000000", confirm: true },
  approve_report: { run_id: "00000000-0000-4000-8000-000000000000" },
};

describe("the write limit in UserState", () => {
  it(`gives exactly ${WRITE_LIMIT} of ${WRITE_LIMIT + 5} truly simultaneous calls a slot`, async () => {
    const { stub, envelope } = await fresh();
    const results = await Promise.all(Array.from({ length: WRITE_LIMIT + 5 }, () => stub.takeWriteSlot(envelope)));
    expect(results.filter((r) => r.ok)).toHaveLength(WRITE_LIMIT);
    for (const refused of results.filter((r) => !r.ok)) {
      expect(refused.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(refused.retryAfterSeconds).toBeLessThanOrEqual(WRITE_WINDOW_MS / 1000);
    }
  });

  it("says when the oldest call leaves the window, and frees a slot then", async () => {
    const { stub, envelope } = await fresh();
    // 20 calls made 50 seconds ago: the first slot frees up in about 10 seconds.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.kv.put("writes", Array.from({ length: WRITE_LIMIT }, () => Date.now() - 50_000));
    });
    const refused = await stub.takeWriteSlot(envelope);
    if (refused.ok) throw new Error("expected the 21st call to be refused");
    expect(refused.retryAfterSeconds).toBeGreaterThanOrEqual(9);
    expect(refused.retryAfterSeconds).toBeLessThanOrEqual(11);
    // A minute and a bit later, those calls have left the window.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.kv.put("writes", Array.from({ length: WRITE_LIMIT }, () => Date.now() - WRITE_WINDOW_MS - 1));
    });
    expect(await stub.takeWriteSlot(envelope)).toEqual({ ok: true, remaining: WRITE_LIMIT - 1 });
  });

  it("counts each person in each company on their own", async () => {
    const { stub, envelope, who } = await fresh();
    await useAllSlots(stub, envelope);
    expect((await stub.takeWriteSlot(envelope)).ok).toBe(false);
    // The same user ID in another company has its own object, and its own count.
    const elsewhere = tenant(who.userId, "lahore-traders", "admin");
    expect(await userState(elsewhere).takeWriteSlot(tenantEnvelope(elsewhere))).toMatchObject({ ok: true });
    // So does a colleague in the same company.
    const colleague = tenant(`colleague-${crypto.randomUUID().slice(0, 8)}`, "karachi-foods", "member");
    expect(await userState(colleague).takeWriteSlot(tenantEnvelope(colleague))).toMatchObject({ ok: true });
  });

  it("refuses to count for anyone but the object's owner", async () => {
    const { stub, envelope, who } = await fresh();
    await stub.takeWriteSlot(envelope);
    const other = tenantEnvelope(tenant(who.userId, "lahore-traders", "admin"));
    expect(await stub.takeWriteSlot(other)).toMatchObject({ ok: false, reason: expect.stringMatching(/another user or company/) });
  });
});

describe("the write limit in the tools", () => {
  it("covers every write tool the server lists", async () => {
    const { client } = await fresh();
    const { tools } = await client.listTools();
    const writes = tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name);
    expect(writes.sort()).toEqual(Object.keys(WRITE_CALLS).sort());
  });

  it.each(Object.keys(WRITE_CALLS))("%s is refused over the limit, with when to try again", async (name) => {
    const { call, stub, envelope } = await fresh();
    await useAllSlots(stub, envelope);
    const result = await call(name, WRITE_CALLS[name]);
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/^Rate limit reached: each user can make at most 20 changes per 60 seconds\. Nothing was done\. Wait \d+ seconds? \(until about \d\d:\d\d:\d\d UTC\), then make this same call again\./);
  });

  it("changes nothing when it refuses a call", async () => {
    const { call, stub, envelope } = await fresh();
    await useAllSlots(stub, envelope);
    expect((await call("add_to_draft", WRITE_CALLS.add_to_draft)).isError).toBe(true);
    // view_draft only reads, so it isn't limited, and it shows the draft is still empty.
    const view = (await call("view_draft")) as ToolResult & { structuredContent?: unknown };
    expect(view.isError).toBeFalsy();
    expect(view.structuredContent).toMatchObject({ products: 0 });
  });

  it(`lets exactly ${WRITE_LIMIT} of ${WRITE_LIMIT + 5} simultaneous tool calls through`, async () => {
    const { call } = await fresh();
    // clear_draft on an empty draft succeeds without touching the database.
    const results = await Promise.all(Array.from({ length: WRITE_LIMIT + 5 }, () => call("clear_draft")));
    expect(results.filter((r) => !r.isError)).toHaveLength(WRITE_LIMIT);
    expect(results.filter((r) => r.isError && /Rate limit reached/.test(text(r)))).toHaveLength(5);
  });

  it("counts different write tools against one limit, even all at once", async () => {
    // What a client that really runs "parallel" calls does: 25 writes in flight
    // together, through two tools. None needs the database. Clients that run
    // them one after another are slower, so the limit refills as they go; the
    // manual test in the client asks for more calls to make up for that.
    const { call } = await fresh();
    const results = await Promise.all(
      Array.from({ length: WRITE_LIMIT + 5 }, (_, i) =>
        i % 2 === 0 ? call("add_to_draft", { lines: [{ product: "Sunflower Oil 5L", quantity: 1 }] }) : call("clear_draft"),
      ),
    );
    const limited = results.filter((r) => r.isError && /Rate limit reached/.test(text(r)));
    expect(limited).toHaveLength(5);
    // Step 16: a clear_draft that finds a draft asks for confirmation (an
    // isError result that still took its slot), so count the calls that got
    // past the limit rather than the ones that succeeded.
    expect(results.filter((r) => !/Rate limit reached/.test(text(r)))).toHaveLength(WRITE_LIMIT);
  });
});
