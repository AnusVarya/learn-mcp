import { describe, expect, it } from "vitest";
import { parseCsv } from "../src/imports/csv";
import { importMessages } from "../src/imports/messages";
import { MAX_IMPORT_BYTES, MAX_IMPORT_ROWS, planImport, ROWS_PER_MESSAGE } from "../src/imports/plan";

// The checks bulk_import_orders makes before it records or queues anything,
// and how it packs rows into queue messages. Plain functions: no database,
// no queue.

const HEADER = "order_ref,customer,order_date,product,quantity";
const csv = (...rows: string[]) => [HEADER, ...rows].join("\n");

describe("parseCsv", () => {
  it("reads quoted fields with commas, doubled quotes and line breaks, CRLF lines and a byte order mark", () => {
    const result = parseCsv('﻿a,b\r\n"Shop, Ltd","say ""hi""\nthere"\r\nx,\n\n');
    expect(result).toEqual({ ok: true, records: [["a", "b"], ["Shop, Ltd", 'say "hi"\nthere'], ["x", ""]] });
  });

  it("refuses a quote that is never closed, or one in the middle of a field", () => {
    expect(parseCsv('a,"open\nb')).toMatchObject({ ok: false, error: expect.stringMatching(/Line 1: a quoted field is never closed/) });
    expect(parseCsv('a,b"c"')).toMatchObject({ ok: false, error: expect.stringMatching(/a quote can only start a field/) });
  });
});

describe("planImport", () => {
  it("groups rows into orders by order_ref and keeps row numbers", () => {
    const result = planImport(csv("A-1,Gulshan Mart,2026-12-01,Sunflower Oil 5L,2", "B-1,Gulshan Mart,,Sugar 1kg,1", "A-1,Gulshan Mart,2026-12-01,Basmati Rice 5kg,1"));
    if (!result.ok) throw new Error(result.error);
    expect(result.plan).toMatchObject({ totalRows: 3, totalOrders: 2 });
    // A-1's two rows travel together, though they weren't next to each other.
    expect(result.plan.batches).toEqual([
      [
        { row: 1, order_ref: "A-1", customer: "Gulshan Mart", order_date: "2026-12-01", product: "Sunflower Oil 5L", quantity: "2" },
        { row: 3, order_ref: "A-1", customer: "Gulshan Mart", order_date: "2026-12-01", product: "Basmati Rice 5kg", quantity: "1" },
        { row: 2, order_ref: "B-1", customer: "Gulshan Mart", order_date: "", product: "Sugar 1kg", quantity: "1" },
      ],
    ]);
  });

  it(`packs whole orders into messages of at most ${ROWS_PER_MESSAGE} rows, never splitting one`, () => {
    // 30 orders of 3 rows: 16 orders (48 rows) fit in a message, then 14 (42 rows).
    const rows = Array.from({ length: 90 }, (_, i) => `O-${Math.floor(i / 3)},Gulshan Mart,,Product ${i % 3},1`);
    const result = planImport(csv(...rows));
    if (!result.ok) throw new Error(result.error);
    expect(result.plan.batches.map((b) => b.length)).toEqual([48, 42]);
    const refs = result.plan.batches.map((b) => new Set(b.map((r) => r.order_ref)));
    for (const ref of refs[0]!) expect(refs[1]!.has(ref)).toBe(false);
  });

  it("accepts the header in any case, with spaces around the names", () => {
    expect(planImport(" ORDER_REF , Customer,order_date,product,quantity\nA-1,Gulshan Mart,,Sugar 1kg,1").ok).toBe(true);
  });

  it("refuses a company column, saying the file can't choose the company", () => {
    const result = planImport(`company,${HEADER}\nother-co,A-1,Gulshan Mart,,Sugar 1kg,1`);
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/'company' column\. Orders are always imported into the company this connection is for/) });
    expect(planImport(`${HEADER},org_id\nA-1,Gulshan Mart,,Sugar 1kg,1,other-co`)).toMatchObject({ ok: false, error: expect.stringMatching(/'org_id' column/) });
  });

  it("refuses a wrong header, an empty file and a header with no rows", () => {
    expect(planImport("customer,product,quantity\nGulshan Mart,Sugar 1kg,1")).toMatchObject({ ok: false, error: expect.stringMatching(/header must be exactly/) });
    expect(planImport("")).toMatchObject({ ok: false });
    expect(planImport(`${HEADER}\n\n`)).toMatchObject({ ok: false, error: expect.stringMatching(/no rows/) });
  });

  it("refuses rows with the wrong number of values, no order_ref or a value that's too long, naming the rows", () => {
    const result = planImport(csv("A-1,Gulshan Mart,,Sugar 1kg", ",Gulshan Mart,,Sugar 1kg,1", `A-3,${"x".repeat(255)},,Sugar 1kg,1`));
    expect(result).toMatchObject({ ok: false });
    if (result.ok) return;
    expect(result.error).toMatch(/row 1 has 4 values, not 5/);
    expect(result.error).toMatch(/row 2 has no order_ref/);
    expect(result.error).toMatch(/row 3's customer is longer than 254 characters/);
  });

  it(`refuses more than ${MAX_IMPORT_ROWS} rows, more than ${MAX_IMPORT_BYTES} bytes, and an order of more than 50 rows`, () => {
    const many = Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, i) => `O-${i},G,,P,1`);
    expect(planImport(csv(...many))).toMatchObject({ ok: false, error: expect.stringMatching(/1,001 rows; at most 1,000/) });
    // Urdu letters take 2 bytes each in UTF-8, so the limit is in bytes, not characters.
    // 300 rows of about 410 bytes: about 123,000 bytes, but only about 63,000 characters.
    const big = csv(...Array.from({ length: 300 }, (_, i) => `O-${i},${"ک".repeat(200)},,P,1`));
    expect(big.length).toBeLessThan(MAX_IMPORT_BYTES);
    expect(planImport(big)).toMatchObject({ ok: false, error: expect.stringMatching(/bytes; the limit is 100,000/) });
    const huge = Array.from({ length: 51 }, (_, i) => `BIG,Gulshan Mart,,Product ${i},1`);
    expect(planImport(csv(...huge))).toMatchObject({ ok: false, error: expect.stringMatching(/BIG \(51 rows\)/) });
  });
});

describe("importMessages", () => {
  it("wraps each batch in the same tenant envelope and import ID", () => {
    const result = planImport(csv("A-1,Gulshan Mart,,Sugar 1kg,1"));
    if (!result.ok) throw new Error(result.error);
    const tenant = { orgId: "org-a", userId: "user-a", requestId: "req-1" };
    const importId = crypto.randomUUID();
    expect(importMessages(tenant, importId, result.plan.batches)).toEqual([{ v: 1, tenant, importId, rows: result.plan.batches[0] }]);
  });
});
