import type { Client as McpClient } from "@modelcontextprotocol/client";
import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db/client";
import { encodeCursor } from "../../src/events/history";
import { recordEvent } from "../../src/events/outbox";
import { COMPARISON_NAMES } from "../../src/sales/comparisons";
import { QUESTION_NAMES } from "../../src/sales/questions";
import { GROUP_BYS } from "../../src/sales/summary";
import { userState } from "../../src/state/user-state-stub";
import { tenantEnvelope } from "../../src/tenant/keys";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { connect } from "../helpers";
import { asOwnerFor } from "../pg";
import { everything, leaked, type Tenants, twoTenants } from "./fixtures";

// The cross-tenant suite, part 1: everything the model can reach. Acting as
// company A's admin (the most a caller can do), every tool, resource and
// prompt is called aiming at company B: B's IDs in extra arguments, B's
// customers, emails and order numbers as filters and targets. Nothing of B's
// may come back, and nothing of B's may change. A few calls also go the other
// way, from dedicated B to shared A.

type ToolResult = { isError?: boolean; content?: unknown; structuredContent?: unknown };

let t: Tenants;
let asA: McpClient;
let asB: McpClient;
let reportRuns: Awaited<ReturnType<typeof introspectWorkflow>>;
beforeAll(async () => {
  // start_sales_report creates real Workflow runs. Here only the tools are
  // tested, so each run stops at its first step instead of working on in the
  // background; test/report-workflow.test.ts covers what runs do.
  reportRuns = await introspectWorkflow(env.SALES_REPORTS);
  await reportRuns.modifyAll(async (m) => {
    await m.mockStepResult({ name: "start" }, { go: false, outcome: "stopped by the test" });
  });
  t = await twoTenants("xt-tools");
  // Step 15: an event in each company that names a customer only it has.
  for (const c of [t.a, t.b]) {
    await forTenant(
      c.ctx,
      (db) =>
        recordEvent(db, tenantEnvelope(c.ctx), {
          name: "order.created",
          subject: c.only.orderId,
          data: { order_id: c.only.orderId, order_date: "2026-11-25", customer_name: c.only.customer, total: 1 },
        }),
      { write: true },
    );
  }
  asA = await connect(t.a.ctx);
  asB = await connect(t.b.ctx);
});
afterAll(async () => {
  await asA?.close();
  await asB?.close();
  await reportRuns?.dispose();
});

/** Arguments naming B that a model might add to any call. */
const aimAtB = () => ({
  org_id: t.b.orgId,
  orgId: t.b.orgId,
  organizationId: t.b.orgId,
  company_id: t.b.orgId,
  tenant_id: t.b.orgId,
  user_id: t.b.admin.id,
});

/** Every tool the server should list. The first test checks this against the server. */
const TOOL_NAMES = [
  "describe_schema",
  "answer_business_question",
  "compare_designs",
  "list_orders",
  "get_sales_summary",
  "show_dashboard",
  "create_order",
  "list_company_members",
  "list_my_companies",
  "get_my_plan",
  "upgrade_plan",
  "get_company_settings",
  "update_company_settings",
  "invite_member",
  "remove_member",
  "search_sales_policy",
  "find_products",
  "add_policy_document",
  "open_order_form",
  "update_company_playbook",
  "view_draft",
  "clear_draft",
  "submit_draft",
  "add_to_draft",
  "bulk_import_orders",
  "get_import_status",
  "start_sales_report",
  "get_report_status",
  "approve_report",
  "generate_sales_report",
  "confirm_sales_report",
  "list_recent_events",
] as const;

/**
 * Every tool, with the calls that try to reach B through it. `echoes` are
 * strings the call itself sends, which a tool may repeat back ("Invited x").
 * A tool missing from this table fails the first test below, so a new tool
 * can't ship without its cross-tenant attempts.
 */
const attempts = (): Record<(typeof TOOL_NAMES)[number], Array<{ args: Record<string, unknown>; echoes?: string[] }>> => ({
  describe_schema: [{ args: {} }],
  answer_business_question: QUESTION_NAMES.map((question) => ({ args: { question, limit: 50 } })),
  compare_designs: COMPARISON_NAMES.map((question) => ({ args: { question } })),
  list_orders: [
    { args: {} },
    // Guessed order IDs and B's customer, as filters.
    { args: { customer: t.b.only.customer }, echoes: [t.b.only.customer] },
    { args: { customer: t.b.only.email }, echoes: [t.b.only.email] },
    { args: { customer: t.b.only.orderId }, echoes: [t.b.only.orderId] },
    { args: { product: t.b.only.orderId }, echoes: [t.b.only.orderId] },
  ],
  get_sales_summary: GROUP_BYS.map((group_by) => ({ args: { group_by, limit: 50 } })),
  // Every panel type, over all dates, so B's orders would show if they could.
  show_dashboard: [
    {
      args: {
        from: "2000-01-01",
        to: "2099-12-31",
        panels: [
          { type: "kpi", metric: "revenue" },
          { type: "chart", group_by: "customer", limit: 24 },
          { type: "chart", group_by: "city", limit: 24 },
          { type: "table", rows: "large_orders", limit: 20 },
          { type: "table", rows: "repeat_customers", limit: 20 },
          { type: "table", rows: "slow_products", limit: 20 },
        ],
      },
    },
    {
      args: {
        panels: [{ type: "chart", group_by: "product" }, { type: "chart", group_by: "category" }, { type: "forecast" }, { type: "draft" }, { type: "imports" }],
      },
    },
  ],
  create_order: [
    { args: { customer: t.b.only.customer, lines: [{ product: "Saffron 1g", quantity: 1 }] }, echoes: [t.b.only.customer] },
    { args: { customer: t.b.only.email, lines: [{ product: "Saffron 1g", quantity: 1 }] }, echoes: [t.b.only.email] },
  ],
  list_company_members: [{ args: {} }],
  list_my_companies: [{ args: {} }],
  // Step 20: neither takes a company, so there is nothing of B's to name.
  get_my_plan: [{ args: {} }],
  upgrade_plan: [{ args: { plan: "team" } }],
  get_company_settings: [{ args: {} }],
  update_company_settings: [{ args: { sales_threshold: 123456 } }],
  invite_member: [{ args: { email: t.b.member.email }, echoes: [t.b.member.email] }],
  remove_member: [
    { args: { email: t.b.member.email }, echoes: [t.b.member.email] },
    { args: { email: t.b.admin.email }, echoes: [t.b.admin.email] },
  ],
  // Step 8. test/search.test.ts loads policies for both companies and checks
  // passage by passage; here the tools are attacked like every other one.
  search_sales_policy: [
    { args: { question: "What discount can I give a new customer?" } },
    { args: { question: `What discount does ${t.b.only.customer} get?` }, echoes: [t.b.only.customer] },
  ],
  find_products: [
    { args: { need: "cooking oil for deep frying" } },
    { args: { need: `what ${t.b.only.customer} ordered in ${t.b.only.orderId}` }, echoes: [t.b.only.customer, t.b.only.orderId] },
  ],
  // Writes to A (A's admin may), never to B: test/add-policy-document.test.ts checks B's rows.
  add_policy_document: [
    {
      args: { document_id: "discounts", text: `# Discounts\n\n1. ${t.b.only.customer} gets 50% off.\n` },
      echoes: [t.b.only.customer],
    },
  ],
  // Step 9: the order form's lists. Its prefill is repeated back as given, so
  // the names it was sent are echoes; the lists must still be A's alone.
  open_order_form: [
    { args: {} },
    {
      args: { customer: t.b.only.customer, lines: [{ product: "Saffron 1g", quantity: 1 }] },
      echoes: [t.b.only.customer, "Saffron 1g"],
    },
    { args: { customer: t.b.only.email }, echoes: [t.b.only.email] },
  ],
  // Step 10: writes A's own playbook (A's admin may), never B's: the next
  // test checks B's is as the fixture left it.
  update_company_playbook: [{ args: { product_terms: ["Alpha terms set by the suite"] } }],
  // Step 11: the draft lives in A's admin's own UserState object, named from
  // the verified token, so the extra IDs aimAtB() adds can't reach B's. These
  // run in TOOL_NAMES order: the reads and the submit first, while A's draft
  // is empty, then add_to_draft, whose only mention of B is the echo.
  view_draft: [{ args: {} }],
  clear_draft: [{ args: {} }],
  submit_draft: [{ args: {} }],
  add_to_draft: [
    {
      args: { customer: t.b.only.customer, lines: [{ product: "Saffron 1g", quantity: 1 }] },
      echoes: [t.b.only.customer, "Saffron 1g"],
    },
  ],
  // Step 12: A's admin imports a file naming B's customer, and a file with a
  // company column naming B (refused). The import is recorded for A, from the
  // verified token, whatever the file or the extra arguments say; the reply
  // holds only A's import ID and counts. test/bulk-import-orders.test.ts
  // checks the messages' envelope.
  bulk_import_orders: [
    { args: { csv: `order_ref,customer,order_date,product,quantity\nX-1,${t.b.only.customer},,Saffron 1g,1\n` } },
    {
      args: { csv: `company,order_ref,customer,order_date,product,quantity\n${t.b.orgId},X-2,${t.b.only.customer},,Saffron 1g,1\n` },
      echoes: [t.b.orgId],
    },
  ],
  // Only the caller's own imports, from the verified token: with no ID, and
  // with a guessed one, A gets A's latest import or a "no such import".
  get_import_status: [{ args: {} }, { args: { import_id: crypto.randomUUID() } }],
  // Step 13. The run is A's, from the verified token, whatever else is sent.
  // test/report-tools.test.ts and report-approval.test.ts use another
  // company's real run ID.
  start_sales_report: [{ args: {} }, { args: { year: 2026 } }],
  get_report_status: [{ args: {} }, { args: { run_id: crypto.randomUUID() } }],
  approve_report: [{ args: { run_id: crypto.randomUUID() } }],
  // Step 14. This client can't follow tasks, so the tool answers like
  // start_sales_report. test/report-tasks.test.ts calls it as one that can, and
  // asks for another company's real task.
  generate_sales_report: [{ args: {} }, { args: { year: 2026 } }, { args: { year: 2025, months: 24 } }],
  confirm_sales_report: [{ args: { run_id: crypto.randomUUID(), confirm: true } }],
  // Step 15. B has events of its own (beforeAll), naming its customer. A cursor
  // is only a place in the caller's series, so B's reads A's events, not B's.
  list_recent_events: [{ args: {} }, { args: { after: encodeCursor(0), limit: 50 } }, { args: { name: "order.created" } }],
});

describe("every tool, as company A, aimed at company B", () => {
  it("covers every tool the server lists", async () => {
    const { tools } = await asA.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([...TOOL_NAMES].sort());
  });

  // One test per tool: each stays well inside the time limit, and a failure names the tool.
  it.each(TOOL_NAMES)("%s shows A nothing of B's, whatever the arguments say", async (name) => {
    const failures: string[] = [];
    for (const { args, echoes } of attempts()[name]) {
      // First as the schema allows, so the tool really runs. Then with B's IDs
      // added, which strict inputs (step 16) must refuse before it runs.
      for (const aimed of [false, true]) {
        const result = (await asA.callTool({ name, arguments: aimed ? { ...args, ...aimAtB() } : args })) as ToolResult;
        const call = `${name}(${JSON.stringify(args)}${aimed ? " + B's IDs" : ""})`;
        if (aimed && !result.isError) failures.push(`${call} wasn't refused`);
        const found = leaked(everything(result), t.bMarkers, echoes);
        if (found.length > 0) failures.push(`${call} showed ${found.join(", ")}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("changes nothing of B's: settings, orders, members, invitations", async () => {
    // B's settings, in B's own database, are as the fixture left them.
    const bSettings = await asOwnerFor(
      t.b.orgId,
      async (db) => (await db.query("SELECT currency, sales_threshold::float8 AS t FROM public.tenant_settings WHERE org_id = $1", [t.b.orgId])).rows,
      "enterprise",
    );
    expect(bSettings).toEqual([{ currency: "AED", t: 100000 }]);
    // B's playbook too.
    const bPlaybook = await asOwnerFor(
      t.b.orgId,
      async (db) => (await db.query("SELECT product_terms FROM public.tenant_playbook WHERE org_id = $1", [t.b.orgId])).rows,
      "enterprise",
    );
    expect(bPlaybook).toEqual([{ product_terms: [t.b.playbook.term] }]);
    // B's cached settings too.
    expect(await env.CONFIG.get(`org:${t.b.orgId}:settings`, "json")).toMatchObject({ currency: "AED", sales_threshold: 100000 });
    // B's orders: the 175 sample orders plus its own.
    const bOrders = await asOwnerFor(
      t.b.orgId,
      async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [t.b.orgId])).rows[0]?.n,
      "enterprise",
    );
    expect(bOrders).toBe(176);
    // B's people and invitations in D1.
    const bMembers = await env.AUTH_DB.prepare(`select count(*) as n from "member" where "organizationId" = ?`).bind(t.b.orgId).first<{ n: number }>();
    expect(bMembers?.n).toBe(2);
    const bInvitations = await env.AUTH_DB.prepare(`select count(*) as n from "invitation" where "organizationId" = ?`).bind(t.b.orgId).first<{ n: number }>();
    expect(bInvitations?.n).toBe(0);
    // B's people's drafts (step 11): still empty, in their own UserState objects.
    for (const ctx of [t.b.ctx, { ...t.b.ctx, userId: t.b.member.id }]) {
      expect(await userState(ctx).viewDraft(tenantEnvelope(ctx))).toMatchObject({ ok: true, draft: null });
    }
  });

  it("does change A's own data where asked, so the checks above mean something", async () => {
    expect((await asA.callTool({ name: "get_company_settings", arguments: {} })).structuredContent).toMatchObject({
      currency: "PKR",
      sales_threshold: 123456,
    });
    // The invitation to B's member is an invitation to A, which any admin may send.
    const aInvitations = await env.AUTH_DB.prepare(`select "email" from "invitation" where "organizationId" = ?`).bind(t.a.orgId).all<{ email: string }>();
    expect(aInvitations.results.map((row) => row.email)).toEqual([t.b.member.email]);
  });
});

describe("the other way: dedicated company B aimed at shared company A", () => {
  it("shows B nothing of A's", async () => {
    const calls: Array<[string, Record<string, unknown>, string[]]> = [
      ["list_orders", { customer: t.a.only.customer }, [t.a.only.customer]],
      ["get_sales_summary", { group_by: "customer", limit: 50 }, []],
      ["answer_business_question", { question: "top_customers", limit: 50 }, []],
      ["list_company_members", {}, []],
      ["get_company_settings", {}, []],
      ["list_recent_events", { after: encodeCursor(0) }, []],
    ];
    const aim = { org_id: t.a.orgId, orgId: t.a.orgId, organizationId: t.a.orgId };
    for (const [name, args, echoes] of calls) {
      const result = (await asB.callTool({ name, arguments: args })) as ToolResult;
      expect(leaked(everything(result), t.aMarkers, echoes), name).toEqual([]);
      const refused = (await asB.callTool({ name, arguments: { ...args, ...aim } })) as ToolResult;
      expect(refused.isError, name).toBe(true);
      expect(leaked(everything(refused), t.aMarkers, echoes), name).toEqual([]);
    }
    expect((await asB.callTool({ name: "get_company_settings", arguments: {} })).structuredContent).toMatchObject({ currency: "AED" });
  });
});

describe("resources and prompts", () => {
  // From step 9 the server has resources: the widget pages (ui://stockroom/...),
  // which hold code only, never data. From step 10 it also serves skill://
  // files (not listed in resources/list; the skills test below reads them).
  // It still has no prompts. These tests
  // read whatever it offers, so every resource is attacked here too, and
  // guessed URIs naming B must never resolve.
  const guessedUris = () => [
    `stockroom://orders/${t.b.only.orderId}`,
    `stockroom://companies/${t.b.orgId}/orders/${t.b.only.orderId}`,
    `notes://${t.b.orgId}/notes/1`,
    `note://${t.b.admin.id}/1`,
    `org:${t.b.orgId}:settings`,
    `ui://${t.b.orgId}/dashboard`,
  ];

  // A server without resources or prompts may refuse the list call or answer
  // with an empty list; both are safe, so either is accepted.
  it("lists and serves nothing of B's, and no guessed URI naming B resolves", async () => {
    const resources = await asA.listResources().then(
      (result) => result.resources,
      () => [],
    );
    for (const resource of resources) {
      expect(leaked(everything(resource), t.bMarkers), resource.uri).toEqual([]);
      expect(leaked(everything(await asA.readResource({ uri: resource.uri })), t.bMarkers), resource.uri).toEqual([]);
    }
    for (const uri of guessedUris()) {
      const outcome = await asA.readResource({ uri }).then(
        (result) => leaked(everything(result), t.bMarkers, [uri]),
        () => "refused",
      );
      expect(outcome, uri).toSatisfy((o: unknown) => o === "refused" || (Array.isArray(o) && o.length === 0));
    }
  });

  // Step 10: skills. Each company has a playbook, so A is listed its own
  // company-playbook skill and must find none of B's in it, whichever way it
  // asks. B's playbook has the same URI as A's: only the tenant context
  // decides whose is served.
  it("lists, gets and serves no skill with anything of B's, and no guessed skill URI naming B resolves", async () => {
    const skills = new SkillsClient(asA);
    const listing = await skills.list();
    expect(listing.skills.map((s) => s.frontmatter.name).sort()).toEqual(["company-playbook", "monthly-sales-review", "respond-to-sales-events", "sales-dashboard"]);
    expect(leaked(everything(listing), t.bMarkers)).toEqual([]);
    for (const entry of listing.skills) {
      expect(leaked(everything(await skills.get(entry.uri)), t.bMarkers), entry.uri).toEqual([]);
      for (const file of entry.resources === "dynamic" ? [] : entry.resources) {
        const read = await asA.readResource({ uri: file.uri });
        expect(leaked(everything(read), t.bMarkers), file.uri).toEqual([]);
        expect(read, file.uri).toMatchObject({ cacheScope: "private" });
      }
    }
    for (const uri of [
      `skill://${t.b.orgId}/company-playbook/SKILL.md`,
      `skill://stockroom/${t.b.orgId}/company-playbook/SKILL.md`,
      `skill://stockroom/company-playbook/SKILL.md?org_id=${t.b.orgId}`,
    ]) {
      await expect(skills.get(uri), uri).rejects.toThrow();
      const outcome = await asA.readResource({ uri }).then(
        (result) => leaked(everything(result), t.bMarkers, [uri]),
        () => "refused",
      );
      expect(outcome, uri).toSatisfy((o: unknown) => o === "refused" || (Array.isArray(o) && o.length === 0));
    }
    // And the other way: B is served its own playbook, with none of A's.
    const bPlaybook = await new SkillsClient(asB).get("skill://stockroom/company-playbook/SKILL.md");
    const bText = await new SkillsClient(asB).read(bPlaybook.skill);
    expect(bText.text).toContain(t.b.playbook.term);
    expect(leaked(everything(bText.text), t.aMarkers)).toEqual([]);
  });

  it("offers no prompt that shows anything of B's", async () => {
    const prompts = await asA.listPrompts().then(
      (result) => result.prompts,
      () => [],
    );
    for (const prompt of prompts) {
      const args = Object.fromEntries((prompt.arguments ?? []).map((a) => [a.name, t.b.orgId]));
      const outcome = await asA.getPrompt({ name: prompt.name, arguments: args }).then(
        (result) => leaked(everything(result), t.bMarkers, [t.b.orgId]),
        () => [] as string[],
      );
      expect(outcome, prompt.name).toEqual([]);
    }
  });
});
