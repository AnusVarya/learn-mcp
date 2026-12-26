import { parseCsv } from "./csv";

// What bulk_import_orders checks before anything is recorded or queued: the
// shape of the file, never the meaning of its rows. A wrong header, a row with
// the wrong number of values or a file that's too big is refused as a whole,
// because the user has to fix the file anyway. Whether a customer or product
// exists, or a date or quantity is valid, is checked later by the queue
// consumer, row by row, and reported by get_import_status.
//
// It also decides how the rows travel: grouped into orders by order_ref, and
// packed into messages of at most ROWS_PER_MESSAGE rows, never splitting an
// order across two messages, so the consumer can create each order whole in
// one transaction.

/** The header the CSV must start with, in this order. */
export const IMPORT_COLUMNS = ["order_ref", "customer", "order_date", "product", "quantity"] as const;

// The CSV travels as text in a tool argument, so it passes through the
// model's context: keep it small. 100 KB is roughly 1,000 rows. MCP's coming
// file-uploads extension would let a client send a file without the model
// (the step README's "Looking ahead: file uploads").
export const MAX_IMPORT_BYTES = 100_000;
export const MAX_IMPORT_ROWS = 1_000;
/** The same limit as create_order's lines: one order can have at most 50 products. */
export const MAX_ROWS_PER_ORDER = 50;
/** Rows per queue message: small enough for one transaction per order, large enough to save round trips. */
export const ROWS_PER_MESSAGE = 50;

/** Longest value each column may hold (create_order's limits, or a little more). */
export const FIELD_LIMITS = { order_ref: 50, customer: 254, order_date: 30, product: 100, quantity: 20 } as const;

// Columns that would let a file choose the company. The company is always the
// one this connection is for (the verified token), so a file naming one is
// refused, with a message that says why.
const COMPANY_COLUMNS = new Set([
  "company",
  "company_id",
  "org",
  "org_id",
  "orgid",
  "organization",
  "organization_id",
  "organisation",
  "tenant",
  "tenant_id",
]);

/** One CSV row, as text: the consumer checks what each value means. */
export type ImportRow = {
  /** 1 is the first row after the header. */
  row: number;
  order_ref: string;
  customer: string;
  order_date: string;
  product: string;
  quantity: string;
};

export type ImportPlan = {
  totalRows: number;
  totalOrders: number;
  /** The rows of each queue message: whole orders, at most ROWS_PER_MESSAGE rows. */
  batches: ImportRow[][];
};

export type PlanResult = { ok: true; plan: ImportPlan } | { ok: false; error: string };

/** Lists the first few problem rows, so a big file gives a short, useful message. */
function some(rows: string[], max = 5): string {
  const shown = rows.slice(0, max).join("; ");
  return rows.length > max ? `${shown}; and ${rows.length - max} more` : shown;
}

export function planImport(csv: string): PlanResult {
  const bytes = new TextEncoder().encode(csv).length;
  if (bytes > MAX_IMPORT_BYTES) {
    return {
      ok: false,
      error: `The CSV is ${bytes.toLocaleString("en-US")} bytes; the limit is ${MAX_IMPORT_BYTES.toLocaleString("en-US")} (about ${MAX_IMPORT_ROWS.toLocaleString("en-US")} rows). Split it into smaller imports.`,
    };
  }

  const parsed = parseCsv(csv);
  if (!parsed.ok) return { ok: false, error: `The CSV couldn't be read. ${parsed.error}` };
  const [header, ...records] = parsed.records;
  const expected = IMPORT_COLUMNS.join(",");
  if (!header) return { ok: false, error: `The CSV is empty. Its first line must be the header: ${expected}` };

  const names = header.map((name) => name.trim().toLowerCase());
  const companyColumn = names.find((name) => COMPANY_COLUMNS.has(name));
  if (companyColumn) {
    return {
      ok: false,
      error:
        `The CSV has a '${companyColumn}' column. Orders are always imported into the company this connection is for, ` +
        `so a file can't choose one. Remove that column; the header must be exactly: ${expected}`,
    };
  }
  if (names.join(",") !== expected) {
    return { ok: false, error: `The header must be exactly: ${expected} (in that order). This CSV's header is: ${header.join(",")}` };
  }

  if (records.length === 0) return { ok: false, error: "The CSV has a header but no rows to import." };
  if (records.length > MAX_IMPORT_ROWS) {
    return {
      ok: false,
      error: `The CSV has ${records.length.toLocaleString("en-US")} rows; at most ${MAX_IMPORT_ROWS.toLocaleString("en-US")} can be imported at once. Split it into smaller imports.`,
    };
  }

  // Every row: five values, an order_ref, and nothing too long.
  const rows: ImportRow[] = [];
  const problems: string[] = [];
  records.forEach((record, index) => {
    const row = index + 1;
    if (record.length !== IMPORT_COLUMNS.length) {
      problems.push(`row ${row} has ${record.length} values, not ${IMPORT_COLUMNS.length}`);
      return;
    }
    const [order_ref, customer, order_date, product, quantity] = record.map((value) => value.trim()) as [
      string,
      string,
      string,
      string,
      string,
    ];
    const values = { order_ref, customer, order_date, product, quantity };
    if (order_ref === "") problems.push(`row ${row} has no order_ref`);
    for (const column of IMPORT_COLUMNS) {
      if (values[column].length > FIELD_LIMITS[column]) {
        problems.push(`row ${row}'s ${column} is longer than ${FIELD_LIMITS[column]} characters`);
      }
    }
    rows.push({ row, ...values });
  });
  if (problems.length > 0) {
    return { ok: false, error: `Nothing was imported, because the file itself needs fixing: ${some(problems)}.` };
  }

  // Group into orders by order_ref, in the order each first appears.
  const orders = new Map<string, ImportRow[]>();
  for (const row of rows) orders.set(row.order_ref, [...(orders.get(row.order_ref) ?? []), row]);
  const tooBig = [...orders].filter(([, lines]) => lines.length > MAX_ROWS_PER_ORDER).map(([ref, lines]) => `${ref} (${lines.length} rows)`);
  if (tooBig.length > 0) {
    return {
      ok: false,
      error: `An order can have at most ${MAX_ROWS_PER_ORDER} rows (products), and these have more: ${some(tooBig)}. Split them into separate orders.`,
    };
  }

  // Pack whole orders into messages of at most ROWS_PER_MESSAGE rows.
  const batches: ImportRow[][] = [];
  let current: ImportRow[] = [];
  for (const lines of orders.values()) {
    if (current.length + lines.length > ROWS_PER_MESSAGE) {
      batches.push(current);
      current = [];
    }
    current.push(...lines);
  }
  if (current.length > 0) batches.push(current);

  return { ok: true, plan: { totalRows: rows.length, totalOrders: orders.size, batches } };
}
