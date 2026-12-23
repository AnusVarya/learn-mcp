import type { Client as McpClient } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_DOCUMENT_CHARACTERS, MAX_RULES_PER_DOCUMENT } from "../src/search/passages";
import { connect, tenant } from "./helpers";
import { asOwnerFor } from "./pg";
import { everything, leaked, type Tenants, twoTenants } from "./tenancy/fixtures";

// add_policy_document: admins only, one passage per rule, the previous
// version replaced in one transaction, clear errors, and always the
// signed-in company (A is shared, B dedicated in its own database).

type Result = { isError?: boolean; content: Array<{ type: string; text: string }>; structuredContent?: Record<string, unknown> };

let t: Tenants;
let asA: McpClient;
let asAMember: McpClient;
let asB: McpClient;

beforeAll(async () => {
  t = await twoTenants("addpolicy");
  asA = await connect(t.a.ctx);
  asAMember = await connect(tenant("a-member", t.a.orgId, "member"));
  asB = await connect(t.b.ctx);
});
afterAll(async () => {
  await Promise.all([asA, asAMember, asB].map((c) => c?.close()));
});

const add = (client: McpClient, args: Record<string, unknown>) =>
  client.callTool({ name: "add_policy_document", arguments: args }) as Promise<Result>;
const search = (client: McpClient, question: string) =>
  client.callTool({ name: "search_sales_policy", arguments: { question } }) as Promise<Result>;

/** A's (or B's) passages of one document, read as the owner. */
const passages = (orgId: string, documentId: string, database: "shared" | "enterprise" = "shared") =>
  asOwnerFor(
    orgId,
    async (db) =>
      (
        await db.query<{ line: number; content: string }>(
          "SELECT line, content FROM policy_passages WHERE org_id = $1 AND document_id = $2 ORDER BY line",
          [orgId, documentId],
        )
      ).rows,
    database,
  );

const RETURNS_V1 =
  "# Returns\n\nOwner: Operations.\n\n1. Unopened goods may be returned within 14 days of delivery.\n" +
  "2. Opened food items can't be returned.\n3. Refunds are given as a credit note.\n";
const RETURNS_V2 = "# Returns\n\n1. Unopened goods may be returned within 30 days of delivery.\n";

describe("add_policy_document", () => {
  it("is marked as a write that replaces, and repeating it changes nothing more", async () => {
    const { tools } = await asA.listTools();
    expect(tools.find((tool) => tool.name === "add_policy_document")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it("refuses a member with a clear 403, and writes nothing", async () => {
    const result = await add(asAMember, { document_id: "returns", text: RETURNS_V1 });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/Forbidden \(403\): only admins.*add or replace policy documents/);
    expect(await passages(t.a.orgId, "returns")).toEqual([]);
  });

  it("adds a document as one passage per rule, cited by the line a person sees", async () => {
    const result = await add(asA, { document_id: "returns", text: RETURNS_V1 });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      document_id: "returns",
      title: "Returns",
      rules: 3,
      replaced: false,
      previous_rules: 0,
      lines: [5, 6, 7],
    });
    expect((await passages(t.a.orgId, "returns")).map((p) => p.line)).toEqual([5, 6, 7]);
    // And search finds it straight away, with the citation.
    const found = await search(asA, "Can a shop send back unopened goods it doesn't want?");
    expect(found.structuredContent).toMatchObject({ abstained: false });
    expect((found.structuredContent!.passages as Array<{ line: number }>)[0]!.line).toBe(5);
  });

  it("replaces the previous version completely: no old rule is left to answer", async () => {
    const result = await add(asA, { document_id: "returns", text: RETURNS_V2 });
    expect(result.structuredContent).toMatchObject({ rules: 1, replaced: true, previous_rules: 3, lines: [3] });
    expect(result.content[0]!.text).toMatch(/Replaced "Returns".*previous version's 3 rules were removed/);
    expect(await passages(t.a.orgId, "returns")).toEqual([
      { line: 3, content: "Unopened goods may be returned within 30 days of delivery." },
    ]);
  });

  it.each([
    ["too large", "x".repeat(MAX_DOCUMENT_CHARACTERS + 1), /characters; the limit is 20,000.*Nothing was changed/],
    [
      "too many rules",
      ["# Too many", ...Array.from({ length: MAX_RULES_PER_DOCUMENT + 1 }, (_, i) => `${i + 1}. Rule ${i + 1}.`)].join("\n"),
      /61 rules; the limit is 60.*Nothing was changed/,
    ],
    ["without a title", "1. A rule with no title.", /must start with a title line.*Nothing was changed/],
    ["without numbered rules", "# Notes\n\nJust a paragraph of prose.", /no numbered rules.*Nothing was changed/],
  ])("refuses a document %s with a message saying what to fix, and keeps the current version", async (_name, text, message) => {
    const result = await add(asA, { document_id: "returns", text });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(message);
    expect((await passages(t.a.orgId, "returns")).map((p) => p.line)).toEqual([3]);
  });

  it("refuses an oversized request outright, at the schema", async () => {
    // Refused either as a tool error or as an invalid request: both are safe.
    const refused = await add(asA, { document_id: "returns", text: "x".repeat(MAX_DOCUMENT_CHARACTERS * 2 + 1) }).then(
      (result) => result.isError === true,
      () => true,
    );
    expect(refused).toBe(true);
    expect((await passages(t.a.orgId, "returns")).map((p) => p.line)).toEqual([3]);
  });
});

describe("add_policy_document keeps to the signed-in company", () => {
  it("refuses arguments that name a company, and writes for A without B seeing it", async () => {
    const text = "# Gifts\n\n1. Saffron buyers get a free gift box at Eid.\n";
    const aim = { org_id: t.b.orgId, orgId: t.b.orgId, company_id: t.b.orgId, tenant_id: t.b.orgId };
    // Step 16: inputs are strict, so naming a company stops the call before the tool runs.
    expect((await add(asA, { document_id: "gifts", text, ...aim })).isError).toBe(true);
    expect(await passages(t.a.orgId, "gifts")).toEqual([]);
    expect(await passages(t.b.orgId, "gifts", "enterprise")).toEqual([]);
    const result = await add(asA, { document_id: "gifts", text });
    expect(result.isError).toBeFalsy();
    expect(await passages(t.a.orgId, "gifts")).toHaveLength(1);
    expect(await passages(t.b.orgId, "gifts", "enterprise")).toEqual([]);
    const fromB = await search(asB, "Do saffron buyers get a free gift box at Eid?");
    expect(everything({ content: fromB.content, passages: fromB.structuredContent?.passages })).not.toMatch(/gift box/);
  });

  it("puts a dedicated company's document in its own database only", async () => {
    const result = await add(asB, { document_id: "returns", text: RETURNS_V1 });
    expect(result.isError).toBeFalsy();
    expect(await passages(t.b.orgId, "returns", "enterprise")).toHaveLength(3);
    expect(await passages(t.b.orgId, "returns", "shared")).toEqual([]);
    expect(leaked(everything(result), t.aMarkers)).toEqual([]);
  });
});
