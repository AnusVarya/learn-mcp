import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { applyPlanChange } from "../src/billing/store";
import { companyForStripeId } from "../src/db/client";
import { usageMeter } from "../src/usage/meter-stub";
import { currentMonth } from "../src/usage/plan-usage";
import { connect, rpc, tenant } from "./helpers";

// Each company's units are counted in its own UsageMeter and checked with its
// plan before every tool call.

const vars = env as unknown as { USAGE_LIMITS: string };
beforeAll(() => {
  vars.USAGE_LIMITS = "on";
});
afterAll(() => {
  vars.USAGE_LIMITS = "off";
});

const company = (role: "admin" | "member" = "admin") => tenant(`user-${crypto.randomUUID()}`, `org-${crypto.randomUUID()}`, role);
type Company = ReturnType<typeof company>;

const used = (who: Company) => usageMeter(who).used(who.orgId, currentMonth());
const spend = (who: Company, units: number) => usageMeter(who).charge(who.orgId, currentMonth(), units, 1_000_000);

type Result = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown>; resultType?: string; inputRequests?: Record<string, { params: Record<string, unknown> }> };
const call = async (who: Company, name: string, args: Record<string, unknown> = {}) =>
  (await connect(who, { confirm: false })).callTool({ name, arguments: args }) as unknown as Promise<Result>;

/** Arguments that pass a tool's input check, so the call gets as far as the plan check. */
function argumentsFor(schema: unknown): Record<string, unknown> {
  type Field = { type?: string; enum?: unknown[]; format?: string; pattern?: string; minimum?: number; items?: Field; properties?: Record<string, Field>; required?: string[]; minItems?: number; minLength?: number; anyOf?: Field[]; default?: unknown };
  const value = (name: string, field: Field): unknown => {
    if (field.enum) return field.enum[0];
    if (field.anyOf) return value(name, field.anyOf[0]!);
    if (field.type === "number" || field.type === "integer") return Math.max(1, field.minimum ?? 1);
    if (field.type === "boolean") return false;
    if (field.type === "array") return [value(name, field.items!)];
    if (field.type === "object") return Object.fromEntries((field.required ?? []).map((key) => [key, value(key, field.properties![key]!)]));
    if (field.format === "email") return "a@b.pk";
    if (field.format === "date") return "2026-12-31";
    if (/po_number/.test(name)) return "PO-1";
    if (name === "currency") return "PKR";
    if (name === "time_zone") return "Asia/Karachi";
    return "ABC-1".padEnd(field.minLength ?? 0, "1");
  };
  return value("", schema as Field) as Record<string, unknown>;
}

describe("monthly limits", () => {
  it("counts a call, and refuses one past the limit with a link", async () => {
    const who = company();
    await call(who, "list_suppliers");
    expect(await used(who)).toBe(1);

    await spend(who, 99);
    const refused = await call(who, "list_suppliers");
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain("/billing");
    expect(refused.structuredContent).toMatchObject({ limit_reached: true, monthly_units: 100 });
    expect(await used(who)).toBe(100);

    // Looking at the plan stays possible, and costs nothing.
    expect((await call(who, "get_my_plan")).structuredContent).toMatchObject({ plan: "free", used_units: 100, remaining_units: 0 });
  });

  it("takes the plan from what Stripe confirmed", async () => {
    const who = company();
    await spend(who, 100);
    await applyPlanChange(who.orgId, {
      eventId: `evt_${crypto.randomUUID()}`, type: "test", created: 1, plan: "team", status: "active",
      customerId: "cus_1", subscriptionId: `sub_${crypto.randomUUID()}`, sessionId: `cs_${crypto.randomUUID()}`,
    });
    expect((await call(who, "list_suppliers")).isError).toBeFalsy();
    expect((await call(who, "get_my_plan")).structuredContent).toMatchObject({ plan: "team", monthly_units: 3000, used_units: 101 });
  });

  it("gives the units back when a call does nothing", async () => {
    const who = company("member");
    const refused = await call(who, "remove_member", { email: "a@b.pk" });
    expect(refused.isError).toBe(true);
    expect(await used(who)).toBe(0);
  });
});

describe("every tool", () => {
  it("is refused at the limit, whatever it is, except looking at the plan, upgrading and listing companies", async () => {
    const who = company();
    await spend(who, 100);
    const { tools } = await (await connect(who)).listTools();
    const free = ["get_my_plan", "upgrade_plan", "list_my_companies"];
    for (const tool of tools.filter((t) => !free.includes(t.name))) {
      const answer = await rpc(who, "tools/call", { name: tool.name, arguments: argumentsFor(tool.inputSchema) });
      expect((answer.result as unknown as Result).structuredContent, tool.name).toMatchObject({ limit_reached: true });
    }
    expect((await call(who, "list_my_companies")).structuredContent?.limit_reached).toBeUndefined();
    expect(await used(who)).toBe(100);
  });
});

describe("upgrade_plan", () => {
  afterEach(() => vi.restoreAllMocks());

  it("gives a client without URL elicitation the plain link, and changes nothing", async () => {
    const who = company();
    const answer = await call(who, "upgrade_plan", { plan: "team" });
    expect(answer.content[0]!.text).toContain("/billing");
    expect((await call(who, "get_my_plan")).structuredContent).toMatchObject({ plan: "free" });
  });

  it("asks a URL-capable client to open Checkout, and waits for Stripe to confirm", async () => {
    // Stripe's two answers: the plan's price, then the new Checkout session.
    const sessionId = `cs_${crypto.randomUUID()}`;
    const stripe = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      String(input instanceof Request ? input.url : input).includes("/v1/prices")
        ? Response.json({ object: "list", data: [{ id: "price_team" }] })
        : Response.json({ id: sessionId, url: "https://checkout.stripe.test/pay" }),
    );
    const who = company();
    const params = { name: "upgrade_plan", arguments: { plan: "team" } };

    const first = (await rpc(who, "tools/call", params, { urls: true })).result as unknown as Result & { requestState: string };
    expect(first.resultType).toBe("input_required");
    expect(first.inputRequests!.checkout!.params).toMatchObject({ mode: "url", url: "https://checkout.stripe.test/pay" });
    expect(await companyForStripeId("session", sessionId)).toBe(who.orgId);

    const calls = stripe.mock.calls.length;
    const retry = { ...params, requestState: first.requestState, inputResponses: { checkout: { action: "accept" } } };
    const second = (await rpc(who, "tools/call", retry, { urls: true })).result as unknown as Result;
    expect(second.content[0]!.text).toContain("still on the Free plan");
    expect(stripe.mock.calls.length).toBe(calls); // no second Checkout session
    expect((await call(who, "get_my_plan")).structuredContent).toMatchObject({ plan: "free" });
  });

  it("is for admins only", async () => {
    expect((await call(company("member"), "upgrade_plan", { plan: "team" })).isError).toBe(true);
  });
});
