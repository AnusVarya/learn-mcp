import { beforeAll, describe, expect, it } from "vitest";
import { type Db, forTenant } from "../src/db/client";
import { COMPARISON_NAMES, COMPARISONS, findFlatAnomalies } from "../src/sales/comparisons";
import { eventsAfter, hasUnpublished, lastSeqBefore, latestSeq, markPublished, newestEvents, recordEvent } from "../src/events/outbox";
import { createOrder, OrderRejected } from "../src/sales/create-order";
import { listOrders } from "../src/sales/orders";
import { QUESTION_NAMES, QUESTIONS } from "../src/sales/questions";
import { describeTables } from "../src/sales/schema";
import { GROUP_BYS, salesSummary } from "../src/sales/summary";
import { B_ONLY, type Companies, twoCompanies, withoutRowLevelSecurity } from "./matrix";
import { embedProductDescriptions, loadCompanyPolicies } from "../scripts/policy-loader";
import { TEST_MODEL, testEmbedder } from "../src/search/embeddings";
import { replaceDocument } from "../src/search/documents";
import { searchPolicies, searchProducts } from "../src/search/search";
import { splitIntoPassages } from "../src/search/passages";
import { asOwnerFor } from "./pg";

// The check the data matrix can't do (planted bug 3): does every tool query
// keep to its company by itself, without row-level security's help?
//
// Each tool's queries run twice for company A: once the way the Worker runs
// them (forTenant, the connector role, policies on), and once with row-level
// security out of the way (withoutRowLevelSecurity), relying on their own
// org_id filters alone. The database also holds company B and others with
// the same data, so a query that lost its org_id filter returns more in the
// second run, and the two answers differ.
//
// A new tool query must be added here (and to the data matrix).

let companies: Companies;
beforeAll(async () => {
  companies = await twoCompanies("querycheck");
  // Step 8: the same policies and embedded products for both companies, so a
  // search that lost its org_id filter would return B's rows beside A's.
  const policies = [
    {
      documentId: "discounts",
      source: "policies/test/discounts.md",
      text: "# Discounts\n\n1. Up to 10% off without asking.\n2. A new customer's first order may get 5% off.\n",
    },
  ];
  await Promise.all(
    [companies.a, companies.b].map((company) =>
      asOwnerFor(company, async (db) => {
        await loadCompanyPolicies(db, company, policies, testEmbedder);
        await embedProductDescriptions(db, company, testEmbedder);
      }),
    ),
  );
});

/** The same work, with and without row-level security; the answers must match. */
async function bothWays<T>(work: (db: Db, orgId: string) => Promise<T>): Promise<{ withPolicies: T; filterAlone: T }> {
  const withPolicies = await forTenant({ orgId: companies.a, database: "HYPERDRIVE" }, (db) => work(db, companies.a));
  const filterAlone = await withoutRowLevelSecurity((db) => work(db, companies.a));
  return { withPolicies, filterAlone };
}

describe("every tool query filters by company on its own", () => {
  it("describe_schema's row counts", async () => {
    const counts = (tables: Awaited<ReturnType<typeof describeTables>>) => tables.map((t) => [t.name, t.rowsInYourCompany]);
    const { withPolicies, filterAlone } = await bothWays(async (db, orgId) => counts(await describeTables(db, orgId)));
    expect(filterAlone).toEqual(withPolicies);
  });

  it.each(QUESTION_NAMES)("answer_business_question %s", async (question) => {
    const { withPolicies, filterAlone } = await bothWays(
      async (db, orgId) => (await db.query(QUESTIONS[question].sql, [orgId, null, null, 50])).rows,
    );
    expect(filterAlone).toEqual(withPolicies);
  });

  it.each(COMPARISON_NAMES)("compare_designs %s", async (question) => {
    const { withPolicies, filterAlone } = await bothWays(async (db, orgId) => ({
      anomalies: await findFlatAnomalies(db, orgId),
      flat: (await db.query(COMPARISONS[question].flatSql, [orgId])).rows,
      normalized: (await db.query(COMPARISONS[question].normalizedSql, [orgId])).rows,
    }));
    expect(filterAlone).toEqual(withPolicies);
  });

  it.each([
    ["no filters", { from: null, to: null, customer: null, product: null }],
    ["a customer filter", { from: null, to: null, customer: "gulshan", product: null }],
    ["a product filter and dates", { from: "2026-07-01", to: "2026-11-30", customer: null, product: "saffron" }],
  ])("list_orders with %s", async (_, filters) => {
    const { withPolicies, filterAlone } = await bothWays((db, orgId) => listOrders(db, orgId, filters, null, 50));
    expect(filterAlone).toEqual(withPolicies);
  });

  it.each(GROUP_BYS)("get_sales_summary by %s", async (groupBy) => {
    const { withPolicies, filterAlone } = await bothWays((db, orgId) => salesSummary(db, orgId, groupBy, null, null, 50));
    expect(filterAlone).toEqual(withPolicies);
  });

  it("search_sales_policy's search", async () => {
    const [question] = await testEmbedder.embed(["What discount can a new customer get?"]);
    const { withPolicies, filterAlone } = await bothWays((db, orgId) => searchPolicies(db, orgId, question!, TEST_MODEL));
    expect(withPolicies.length).toBeGreaterThan(0);
    expect(filterAlone).toEqual(withPolicies);
  });

  it("find_products' search", async () => {
    const [need] = await testEmbedder.embed(["cooking oil for deep frying"]);
    const { withPolicies, filterAlone } = await bothWays((db, orgId) => searchProducts(db, orgId, need!, TEST_MODEL, 5));
    expect(withPolicies.length).toBeGreaterThan(0);
    expect(filterAlone).toEqual(withPolicies);
  });

  // Step 15: the outbox, as events/poll, list_recent_events and the consumer read it.
  it("every read of the events outbox, and marking it published", async () => {
    // B has more events than A, so a number that forgot the company would be B's.
    for (const [company, orders] of [[companies.a, 2], [companies.b, 5]] as const) {
      await asOwnerFor(company, async (db) => {
        for (let i = 1; i <= orders; i++) {
          const data = { order_id: `SO-${i}`, order_date: "2026-12-17", customer_name: company, total: i };
          await recordEvent(db, { orgId: company, userId: "u", requestId: "r" }, { name: "order.created", subject: data.order_id, data });
        }
      });
    }
    const later = new Date(Date.now() + 60_000);
    const { withPolicies, filterAlone } = await bothWays(async (db, orgId) => ({
      latest: await latestSeq(db, orgId),
      before: await lastSeqBefore(db, orgId, later),
      after: await eventsAfter(db, orgId, { after: 0, upTo: 99, limit: 50 }),
      newest: await newestEvents(db, orgId, { upTo: 99, since: new Date(0), limit: 50 }),
      unpublished: await hasUnpublished(db, orgId),
    }));
    expect(withPolicies).toMatchObject({ latest: 2, before: 2, unpublished: true });
    expect([withPolicies.after.length, withPolicies.newest.length]).toEqual([2, 2]);
    expect(filterAlone).toEqual(withPolicies);

    const waiting = await withoutRowLevelSecurity(async (db) => {
      await markPublished(db, companies.a, 99);
      return [await hasUnpublished(db, companies.a), await hasUnpublished(db, companies.b)];
    });
    expect(waiting).toEqual([false, true]);
  });

  it("add_policy_document's replace touches only its own company's rows", async () => {
    // With the policies out of the way, a DELETE or upsert that lost its
    // org_id filter would remove or overwrite B's discounts too.
    const { passages } = splitIntoPassages("# Discounts\n\n1. Nothing off, ever.\n");
    const vectors = await testEmbedder.embed(passages.map((p) => p.content));
    const counts = await withoutRowLevelSecurity(async (db) => {
      await replaceDocument(db, {
        orgId: companies.a,
        documentId: "discounts",
        title: "Discounts",
        source: "add_policy_document",
        updatedBy: "query-check",
        passages,
        vectors,
        model: TEST_MODEL,
      });
      const { rows } = await db.query<{ org_id: string; n: number; title: string }>(
        `SELECT p.org_id, count(*)::int AS n, max(d.source) AS title FROM policy_passages AS p
         JOIN policy_documents AS d USING (org_id, document_id)
         WHERE p.org_id = ANY ($1::text[]) AND p.document_id = 'discounts' GROUP BY p.org_id ORDER BY p.org_id`,
        [[companies.a, companies.b]],
      );
      return Object.fromEntries(rows.map((r) => [r.org_id === companies.a ? "a" : "b", { n: r.n, source: r.title }]));
    });
    expect(counts).toEqual({
      a: { n: 1, source: "add_policy_document" },
      b: { n: 2, source: "policies/test/discounts.md" },
    });
  });

  it("create_order's customer lookup and order numbering", async () => {
    // Without the policies, a lookup with no company filter would find B's
    // customer, and numbering with none would continue B's series (SO-20001).
    const filterAlone = await withoutRowLevelSecurity(async (db) => {
      const rejected = await createOrder(db, companies.a, {
        customer: B_ONLY.name,
        orderDate: null,
        lines: [{ product: "Saffron 1g", quantity: 1 }],
      }).catch((error: unknown) => error);
      const created = await createOrder(db, companies.a, {
        customer: "Gulshan Mart",
        orderDate: null,
        lines: [{ product: "Saffron 1g", quantity: 1 }],
      });
      return { rejected, created };
    });
    expect(filterAlone.rejected).toBeInstanceOf(OrderRejected);
    expect(filterAlone.created.order_id).toBe("SO-10176");
  });
});
