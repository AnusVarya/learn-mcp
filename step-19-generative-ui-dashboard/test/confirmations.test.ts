import type { ServerContext } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import * as z from "zod";
import { canonicalJson, confirmationBinding, ConfirmationKeyMissing, confirmationKey, ConfirmForm, sealConfirmation } from "../src/confirm/confirm";
import type { TenantContext } from "../src/tenant/context";
import { connect, rpc, tenant } from "./helpers";

// Step 16: destructive and irreversible tools ask the person to confirm
// (src/confirm/confirm.ts, threat model R1). Each test checks one refusal, and
// that nothing was done: the member is still there.
//
// Most use remove_member, which needs only D1, through rpc() (a 2026-07-28
// client that can show forms, so the elicitation path). The fallback tests
// use a client without forms. Companies: Alpha (two admins, members to
// remove) and Beta, where Alpha's first admin is also an admin, and Beta's
// own admin.

const ALPHA = "confirm-alpha";
const BETA = "confirm-beta";
// New people for every test (beforeEach): each person may make 20 changes a
// minute (step 11), and these tests make many.
let alphaAdmin: TenantContext;
let alphaAdmin2: TenantContext;
let aliInBeta: TenantContext;
let betaAdmin: TenantContext;

type Result = Record<string, unknown> & { isError?: boolean; content?: Array<{ text?: string }>; structuredContent?: Record<string, unknown> };
const text = (r: Result | undefined) => (r?.content ?? []).map((c) => c.text ?? "").join("\n");

/** A member of Alpha to remove, new for each test, so tests don't share state. */
async function newMember(): Promise<string> {
  const id = `c-mem-${crypto.randomUUID().slice(0, 8)}`;
  const email = `${id}@alpha.pk`;
  const now = new Date().toISOString();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(`insert into "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") values (?, ?, ?, 0, ?, ?)`).bind(id, id, email, now, now),
    env.AUTH_DB.prepare(`insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, 'member', ?)`).bind(`m-${id}`, ALPHA, id, now),
  ]);
  return email;
}

const isMember = async (email: string) =>
  (await env.AUTH_DB.prepare(`select 1 from "member" m join "user" u on u."id" = m."userId" where u."email" = ? and m."organizationId" = ?`).bind(email, ALPHA).first()) !== null;

/** The first round: call remove_member and get the form and the sealed state. */
async function ask(ctx: TenantContext, email: string) {
  const answer = await rpc(ctx, "tools/call", { name: "remove_member", arguments: { email } });
  const result = answer.result as Result;
  const form = (result.inputRequests as Record<string, { method: string; params: { mode?: string; message: string; requestedSchema: { properties: Record<string, { type: string }>; required?: string[] } } }>)?.confirm;
  return { result, form, state: result.requestState as string };
}

/** The retry: the same call with the person's answer and the state, as the client sends it. */
async function retry(ctx: TenantContext, email: string, state: string | undefined, typed: string, action: "accept" | "decline" | "cancel" = "accept") {
  const answer = await rpc(ctx, "tools/call", {
    name: "remove_member",
    arguments: { email },
    inputResponses: { confirm: action === "accept" ? { action, content: { typed } } : { action } },
    ...(state !== undefined ? { requestState: state } : {}),
  });
  return answer.result as Result;
}

beforeEach(async () => {
  const run = crypto.randomUUID().slice(0, 8);
  const [ali, aisha, babar] = [`c-ali-${run}`, `c-aisha-${run}`, `c-babar-${run}`];
  alphaAdmin = tenant(ali, ALPHA, "admin");
  alphaAdmin2 = tenant(aisha, ALPHA, "admin");
  aliInBeta = tenant(ali, BETA, "admin");
  betaAdmin = tenant(babar, BETA, "admin");
  const now = new Date().toISOString();
  const user = (id: string, email: string) =>
    env.AUTH_DB.prepare(`insert or replace into "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") values (?, ?, ?, 0, ?, ?)`).bind(id, id, email, now, now);
  const org = (id: string) => env.AUTH_DB.prepare(`insert or replace into "organization" ("id", "name", "slug", "createdAt") values (?, ?, ?, ?)`).bind(id, id, id, now);
  const member = (orgId: string, userId: string) =>
    env.AUTH_DB.prepare(`insert or replace into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, 'admin', ?)`).bind(`m-${orgId}-${userId}`, orgId, userId, now);
  await env.AUTH_DB.batch([
    user(ali, `${ali}@alpha.pk`), user(aisha, `${aisha}@alpha.pk`), user(babar, `${babar}@beta.pk`),
    org(ALPHA), org(BETA),
    member(ALPHA, ali), member(ALPHA, aisha), member(BETA, ali), member(BETA, babar),
  ]);
});

describe("what a confirmation is bound to", () => {
  it("binds company, user, tool and the exact arguments, and nothing from the arguments can name another company", () => {
    expect(confirmationBinding(alphaAdmin, "remove_member", { email: "amina@client.pk", confirmation: "x", typed_confirmation: "y" })).toBe(
      `stockroom.confirm.v1\0confirm-alpha\0${alphaAdmin.userId}\0remove_member\0{"email":"amina@client.pk"}`,
    );
    // The same arguments in another order bind the same; any other difference doesn't.
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
    const base = confirmationBinding(alphaAdmin, "remove_member", { email: "a@alpha.pk" });
    for (const other of [
      confirmationBinding(alphaAdmin2, "remove_member", { email: "a@alpha.pk" }),
      confirmationBinding(aliInBeta, "remove_member", { email: "a@alpha.pk" }),
      confirmationBinding(alphaAdmin, "clear_draft", { email: "a@alpha.pk" }),
      confirmationBinding(alphaAdmin, "remove_member", { email: "b@alpha.pk" }),
    ]) {
      expect(other).not.toBe(base);
    }
  });

  it("asks only for a word to type: one plain text field, never a password, token or card", () => {
    const schema = z.toJSONSchema(ConfirmForm) as { properties: Record<string, { type: string; format?: string }> };
    expect(Object.keys(schema.properties)).toEqual(["typed"]);
    expect(schema.properties.typed).toMatchObject({ type: "string" });
    expect(schema.properties.typed?.format).toBeUndefined();
  });
});

describe("the confirmation key", () => {
  it("names itself when it's missing or too short, instead of failing somewhere in the codec", () => {
    // What happened on the first deploy: the secret existed, but under the wrong name.
    for (const bad of [undefined, "", "short", 42]) expect(() => confirmationKey(bad)).toThrow(ConfirmationKeyMissing);
    expect(() => confirmationKey(undefined)).toThrow(/wrangler secret put CONFIRMATION_KEY/);
    expect(confirmationKey("k".repeat(32))).toBe("k".repeat(32));
  });
});

describe("a form (elicitation) on a client that can show one", () => {
  it("first answers input_required, saying exactly what will happen, and changes nothing", async () => {
    const email = await newMember();
    const { result, form, state } = await ask(alphaAdmin, email);
    expect(result.resultType).toBe("input_required");
    expect(form?.method).toBe("elicitation/create");
    expect(form?.params.message).toContain(`removes ${email} from this company`);
    expect(form?.params.message).toContain(`type: ${email}`);
    expect(Object.keys(form?.params.requestedSchema.properties ?? {})).toEqual(["typed"]);
    expect(form?.params.message).not.toMatch(/password|token|card/i);
    expect(typeof state).toBe("string");
    expect(await isMember(email)).toBe(true);
  });

  it("goes ahead when the person types what was asked, with the state it was given", async () => {
    const email = await newMember();
    const { state } = await ask(alphaAdmin, email);
    const done = await retry(alphaAdmin, email, state, ` ${email.toUpperCase()} `); // trimmed, not case-sensitive
    expect(done.isError).toBeFalsy();
    expect(done.structuredContent).toMatchObject({ removed: true, email });
    expect(await isMember(email)).toBe(false);
  });

  it("refuses a retry whose state is missing", async () => {
    const email = await newMember();
    const refused = await retry(alphaAdmin, email, undefined, email);
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("sealed state was missing");
    expect(await isMember(email)).toBe(true);
  });

  it("refuses a retry whose state was changed", async () => {
    const email = await newMember();
    const { state } = await ask(alphaAdmin, email);
    const [version, body, mac] = state.split(".");
    // Change the body (as a forger would, to stretch the expiry) but keep the MAC.
    const claims = JSON.parse(atob(body!.replaceAll("-", "+").replaceAll("_", "/")));
    const forged = btoa(JSON.stringify({ ...claims, exp: claims.exp + 86_400 })).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    const refused = await retry(alphaAdmin, email, `${version}.${forged}.${mac}`, email);
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("isn't valid for this call");
    expect(await isMember(email)).toBe(true);
  });

  it("refuses a state made for different arguments (it can't approve removing someone else)", async () => {
    const asked = await newMember();
    const target = await newMember();
    const { state } = await ask(alphaAdmin, asked);
    const refused = await retry(alphaAdmin, target, state, target);
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("isn't valid for this call");
    expect(await isMember(target)).toBe(true);
    expect(await isMember(asked)).toBe(true);
  });

  it("refuses an expired state", async () => {
    const email = await newMember();
    const state = await sealConfirmation(alphaAdmin, { tool: "remove_member", args: { email } }, {} as ServerContext, 1);
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    const refused = await retry(alphaAdmin, email, state, email);
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("isn't valid for this call");
    expect(await isMember(email)).toBe(true);
  });

  it("refuses a state replayed by another user of the same company", async () => {
    const email = await newMember();
    const { state } = await ask(alphaAdmin, email);
    const refused = await retry(alphaAdmin2, email, state, email);
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("isn't valid for this call");
    expect(await isMember(email)).toBe(true);
  });

  it("refuses a state replayed by a user of another company", async () => {
    const email = await newMember();
    const { state } = await ask(alphaAdmin, email);
    const refused = await retry(betaAdmin, email, state, email);
    expect(refused.isError).toBe(true);
    // Refused by the seal, before remove_member could even say this person isn't in Beta.
    expect(text(refused)).toContain("isn't valid for this call");
    expect(await isMember(email)).toBe(true);
  });

  it("refuses a state replayed by the same person connected to another company", async () => {
    const email = await newMember();
    const { state } = await ask(alphaAdmin, email);
    const refused = await retry(aliInBeta, email, state, email);
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("isn't valid for this call");
    expect(await isMember(email)).toBe(true);
  });

  it("refuses when the person types something else", async () => {
    const email = await newMember();
    const { state } = await ask(alphaAdmin, email);
    const refused = await retry(alphaAdmin, email, state, "yes");
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("didn't match");
    expect(await isMember(email)).toBe(true);
  });

  it("does nothing when the person declines or cancels", async () => {
    const email = await newMember();
    for (const action of ["decline", "cancel"] as const) {
      const { state } = await ask(alphaAdmin, email);
      const refused = await retry(alphaAdmin, email, state, "", action);
      expect(refused.isError).toBe(true);
      expect(text(refused)).toContain("the user cancelled");
    }
    expect(await isMember(email)).toBe(true);
  });

  it("refuses the same confirmation a second time, even from the same person", async () => {
    const email = await newMember();
    const { state } = await ask(alphaAdmin, email);
    expect((await retry(alphaAdmin, email, state, email)).isError).toBeFalsy();
    const again = await retry(alphaAdmin, email, state, email);
    expect(again.isError).toBe(true);
    expect(text(again)).toContain("already been used once");
  });
});

describe("two calls, on a client that can't show forms", () => {
  const call = async (ctx: TenantContext, args: Record<string, unknown>) =>
    (await rpc(ctx, "tools/call", { name: "remove_member", arguments: args }, { forms: false })).result as Result;

  it("first returns the summary and a sealed confirmation, and changes nothing", async () => {
    const email = await newMember();
    const first = await call(alphaAdmin, { email });
    expect(first.isError).toBe(true);
    expect(text(first)).toMatch(/^Nothing has been done yet\. This removes/);
    expect(first.structuredContent).toMatchObject({ confirmation_required: true, type_to_confirm: email });
    expect(await isMember(email)).toBe(true);
  });

  it("goes ahead when the second call sends the confirmation back with the typed word", async () => {
    const email = await newMember();
    const { confirmation } = (await call(alphaAdmin, { email })).structuredContent as { confirmation: string };
    const done = await call(alphaAdmin, { email, confirmation, typed_confirmation: email });
    expect(done.isError).toBeFalsy();
    expect(await isMember(email)).toBe(false);
  });

  it("refuses a second call without the typed word, or with the wrong one", async () => {
    const email = await newMember();
    const { confirmation } = (await call(alphaAdmin, { email })).structuredContent as { confirmation: string };
    expect(text(await call(alphaAdmin, { email, confirmation }))).toContain("didn't match");
    expect(text(await call(alphaAdmin, { email, confirmation, typed_confirmation: "ok" }))).toContain("didn't match");
    expect(await isMember(email)).toBe(true);
  });

  it("refuses a confirmation replayed by a user from another company", async () => {
    const email = await newMember();
    const { confirmation } = (await call(alphaAdmin, { email })).structuredContent as { confirmation: string };
    const refused = await call(betaAdmin, { email, confirmation, typed_confirmation: email });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("isn't valid for this call");
    expect(await isMember(email)).toBe(true);
  });

  it("refuses a confirmation for different arguments, or one that was changed", async () => {
    const asked = await newMember();
    const target = await newMember();
    const { confirmation } = (await call(alphaAdmin, { email: asked })).structuredContent as { confirmation: string };
    expect(text(await call(alphaAdmin, { email: target, confirmation, typed_confirmation: target }))).toContain("isn't valid for this call");
    const changed = `${confirmation.slice(0, -2)}${confirmation.endsWith("AA") ? "BB" : "AA"}`;
    expect(text(await call(alphaAdmin, { email: asked, confirmation: changed, typed_confirmation: asked }))).toContain("isn't valid for this call");
    expect(await isMember(target)).toBe(true);
    expect(await isMember(asked)).toBe(true);
  });
});

describe("which tools ask", () => {
  it("every tool marked destructive asks, and so do the irreversible ones", async () => {
    const client = await connect(alphaAdmin, { confirm: false });
    const { tools } = await client.listTools();
    const destructive = tools.filter((t) => t.annotations?.destructiveHint === true).map((t) => t.name).sort();
    expect(destructive).toEqual(["add_policy_document", "clear_draft", "remove_member", "update_company_playbook", "update_company_settings"]);
    await client.close();

    // Each of these asks before doing anything, on a client that can show forms.
    // (approve_report asks too, but only once it has found the report in Neon:
    // report-approval.test.ts goes through its confirmation.)
    const firstCalls: Array<[string, Record<string, unknown>]> = [
      ["add_policy_document", { document_id: "returns", text: "# Returns\n\n1. Returns within 7 days." }],
      ["update_company_playbook", { product_terms: ["Payment within 30 days"] }],
      ["update_company_settings", { currency: "PKR" }],
      ["bulk_import_orders", { csv: "order_ref,customer,order_date,product,quantity\nR-1,Gulshan Mart,,Sunflower Oil 5L,1\n" }],
      ["invite_member", { email: "new.admin@alpha.pk", role: "admin" }],
    ];
    for (const [name, args] of firstCalls) {
      const answer = await rpc(alphaAdmin2, "tools/call", { name, arguments: args });
      expect((answer.result as Result).resultType, name).toBe("input_required");
    }
  });

  it("clear_draft asks only when there's a draft to lose", async () => {
    const who = tenant(`c-drafter-${crypto.randomUUID().slice(0, 8)}`, ALPHA, "member");
    expect((await rpc(who, "tools/call", { name: "clear_draft", arguments: {} })).result).toMatchObject({ structuredContent: { cleared: false } });
    await rpc(who, "tools/call", { name: "add_to_draft", arguments: { customer: "Gulshan Mart", lines: [{ product: "Sunflower Oil 5L", quantity: 2 }] } });
    const first = (await rpc(who, "tools/call", { name: "clear_draft", arguments: {} })).result as Result;
    expect(first.resultType).toBe("input_required");
    const message = (first.inputRequests as { confirm: { params: { message: string } } }).confirm.params.message;
    expect(message).toContain("1 product");
    expect(message).toContain("type: CLEAR");
  });

  it("inviting a member doesn't ask, inviting an admin does", async () => {
    const asMember = (await rpc(alphaAdmin, "tools/call", { name: "invite_member", arguments: { email: "plain.member@alpha.pk" } })).result as Result;
    expect(asMember.resultType).not.toBe("input_required");
    const asAdmin = (await rpc(alphaAdmin, "tools/call", { name: "invite_member", arguments: { email: "boss@alpha.pk", role: "admin" } })).result as Result;
    expect(asAdmin.resultType).toBe("input_required");
  });
});
