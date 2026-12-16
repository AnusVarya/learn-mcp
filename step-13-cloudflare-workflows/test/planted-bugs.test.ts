import type { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { listOrders } from "../src/sales/orders";
import {
  asConnectorAfter,
  type Companies,
  countOrders,
  ORDER_COUNT_SQL,
  ORDER_COUNT_SQL_WITHOUT_ORG_FILTER,
  twoCompanies,
  withoutRowLevelSecurity,
  writeForOtherCompany,
} from "./matrix";
import { inRolledBackTransaction, setTenant } from "./pg";

// Planted bugs. A check that has never failed hasn't been shown to work, so
// each bug below is planted (inside a transaction that is rolled back, so the
// real database never changes) and the check meant to catch it must see it.
// NOTES.md has the summary: which check catches which bug, and why.

const NO_FILTERS = { from: null, to: null, customer: null, product: null };

let companies: Companies;
beforeAll(async () => {
  companies = await twoCompanies("planted");
});

describe("bug 1: a policy whose WITH CHECK is true", () => {
  const writeAsA = (plant: (owner: Client) => Promise<void>) =>
    asConnectorAfter(plant, async (db) => {
      await setTenant(db, companies.a);
      return writeForOtherCompany(db, companies.b, companies.bOnlyCustomerId);
    });

  it("the matrix's write check refuses a write for B with the real policy", async () => {
    expect(await writeAsA(async () => {})).toBe("42501");
  });

  it("with WITH CHECK (true) planted, the same check sees the write go through: caught", async () => {
    // USING still hides B's rows from A, so every read check in the matrix
    // still passes. Only trying to write for another company shows the bug.
    const leak = await writeAsA((owner) => owner.query("ALTER POLICY tenant_isolation ON orders WITH CHECK (true)").then(() => {}));
    expect(leak).toBeNull();
  });

  it("a policy with no WITH CHECK at all wouldn't leak: PostgreSQL then checks new rows with USING", async () => {
    const refused = await writeAsA(async (owner) => {
      await owner.query("DROP POLICY tenant_isolation ON orders");
      await owner.query("CREATE POLICY tenant_isolation ON orders FOR ALL TO PUBLIC USING (org_id = current_setting('app.tenant_id', true))");
    });
    expect(refused).toBe("42501");
  });
});

describe("bug 2: a query run outside forTenant", () => {
  it("sees none of A's own orders, so the matrix's 'A sees its own rows' checks fail: caught", async () => {
    // The connector role, list_orders' real query, but no company set: what a
    // tool gets if it opens its own connection instead of calling forTenant.
    const page = await inRolledBackTransaction((db) => listOrders(db, companies.a, NO_FILTERS, null, 50), "connector");
    expect(page.totalMatching).toBe(0); // the matrix expects 175 (data-matrix.test.ts)

    // The same query through forTenant's setting sees all 175.
    const right = await inRolledBackTransaction(async (db) => {
      await setTenant(db, companies.a);
      return listOrders(db, companies.a, NO_FILTERS, null, 50);
    }, "connector");
    expect(right.totalMatching).toBe(175);
  });
});

describe("bug 3: a tool query with no org_id in its WHERE clause", () => {
  it("gives the matrix the right answer anyway, because row-level security hides B's rows: NOT caught", async () => {
    const asTheMatrixSeesIt = await inRolledBackTransaction(async (db) => {
      await setTenant(db, companies.a);
      return {
        right: await countOrders(db, ORDER_COUNT_SQL, companies.a),
        buggy: await countOrders(db, ORDER_COUNT_SQL_WITHOUT_ORG_FILTER, companies.a),
      };
    }, "connector");
    // Same number: the matrix has nothing to notice. The bug is real all the
    // same: the query's only protection is now the policy.
    expect(asTheMatrixSeesIt).toEqual({ right: 175, buggy: 175 });
  });

  it("is caught by the query check, which runs the query with row-level security out of the way", async () => {
    const withoutPolicies = await withoutRowLevelSecurity(async (db) => ({
      right: await countOrders(db, ORDER_COUNT_SQL, companies.a),
      buggy: await countOrders(db, ORDER_COUNT_SQL_WITHOUT_ORG_FILTER, companies.a),
    }));
    expect(withoutPolicies.right).toBe(175);
    // Every company's orders: A's, B's and everyone else's in this database.
    expect(withoutPolicies.buggy).toBeGreaterThan(175 + 176 - 1);
  });
});
