import { beforeAll, describe, expect, it } from "vitest";
import { type Db, forTenant } from "../src/db/client";
import { COMPARISON_NAMES, COMPARISONS, findFlatAnomalies } from "../src/sales/comparisons";
import { createOrder, OrderRejected } from "../src/sales/create-order";
import { listOrders } from "../src/sales/orders";
import { QUESTION_NAMES, QUESTIONS } from "../src/sales/questions";
import { describeTables } from "../src/sales/schema";
import { GROUP_BYS, salesSummary } from "../src/sales/summary";
import { B_ONLY, type Companies, twoCompanies, withoutRowLevelSecurity } from "./matrix";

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
