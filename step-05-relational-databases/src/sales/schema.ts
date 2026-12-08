import * as z from "zod";
import type { Db } from "../db/client";

// What describe_schema reports, read from Postgres's own catalog, so it is
// always the schema as the migrations actually built it.
//
// Only these tables are described: the five normalized tables the business
// questions use, and the flat sheet compare_designs uses. The 1NF and 2NF
// tables in the staging schema are steps of the walkthrough (NOTES.md), not
// something to query. This list is ours; nothing in it comes from the model.
export const DESCRIBED_TABLES = [
  "public.categories",
  "public.products",
  "public.customers",
  "public.orders",
  "public.order_items",
  "staging.flat_sales",
] as const;

const Column = z.object({
  name: z.string(),
  type: z.string().describe("The Postgres type, such as text, bigint, date or numeric(10,2)."),
  nullable: z.boolean().describe("True when the column may be empty (NULL)."),
  generated: z.boolean().describe("True when Postgres generates the value (an identity column)."),
  description: z.string().nullable(),
});

const ForeignKey = z.object({
  columns: z.array(z.string()),
  references: z.object({ table: z.string(), columns: z.array(z.string()) }),
  onDelete: z.enum(["no action", "restrict", "cascade", "set null", "set default"]),
});

export const Table = z.object({
  name: z.string().describe("schema.table, such as public.orders."),
  description: z.string().nullable(),
  rowsInYourCompany: z.number().int().describe("How many rows of this table belong to the user's company."),
  columns: z.array(Column),
  primaryKey: z.array(z.string()),
  foreignKeys: z.array(ForeignKey),
  unique: z.array(z.array(z.string())).describe("Each set of columns whose values may not repeat."),
  checks: z.array(z.string()).describe("CHECK constraints, as Postgres prints them."),
});
export type Table = z.infer<typeof Table>;

const ON_DELETE = { a: "no action", r: "restrict", c: "cascade", n: "set null", d: "set default" } as const;

type ColumnRow = { table_name: string; description: string | null; column: z.infer<typeof Column> };
type ConstraintRow = {
  table_name: string;
  kind: "p" | "f" | "u" | "c";
  columns: string[];
  ref_table: string | null;
  ref_columns: string[] | null;
  on_delete: keyof typeof ON_DELETE;
  definition: string;
};

export async function describeTables(db: Db, orgId: string): Promise<Table[]> {
  const names = [...DESCRIBED_TABLES];
  const columns = await db.query<ColumnRow>(
    `SELECT n.nspname || '.' || c.relname AS table_name,
            obj_description(c.oid, 'pg_class') AS description,
            json_build_object(
              'name', a.attname,
              'type', format_type(a.atttypid, a.atttypmod),
              'nullable', NOT a.attnotnull,
              'generated', a.attidentity <> '',
              'description', col_description(c.oid, a.attnum)) AS column
     FROM pg_class AS c
     JOIN pg_namespace AS n ON n.oid = c.relnamespace
     JOIN pg_attribute AS a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
     WHERE c.oid = ANY($1::text[]::regclass[])
     ORDER BY array_position($1::text[], n.nspname || '.' || c.relname), a.attnum`,
    [names],
  );
  // Primary keys (p), foreign keys (f), UNIQUE (u) and CHECK (c) constraints,
  // with their columns in key order.
  const constraints = await db.query<ConstraintRow>(
    `SELECT n.nspname || '.' || c.relname AS table_name, k.contype AS kind,
            array(SELECT a.attname::text FROM unnest(k.conkey) WITH ORDINALITY AS col(num, pos)
                  JOIN pg_attribute AS a ON a.attrelid = k.conrelid AND a.attnum = col.num ORDER BY col.pos) AS columns,
            CASE WHEN k.contype = 'f' THEN rn.nspname || '.' || rc.relname END AS ref_table,
            array(SELECT a.attname::text FROM unnest(k.confkey) WITH ORDINALITY AS col(num, pos)
                  JOIN pg_attribute AS a ON a.attrelid = k.confrelid AND a.attnum = col.num ORDER BY col.pos) AS ref_columns,
            k.confdeltype AS on_delete,
            pg_get_constraintdef(k.oid) AS definition
     FROM pg_constraint AS k
     JOIN pg_class AS c ON c.oid = k.conrelid
     JOIN pg_namespace AS n ON n.oid = c.relnamespace
     LEFT JOIN pg_class AS rc ON rc.oid = k.confrelid
     LEFT JOIN pg_namespace AS rn ON rn.oid = rc.relnamespace
     WHERE k.conrelid = ANY($1::text[]::regclass[]) AND k.contype IN ('p', 'f', 'u', 'c')
     ORDER BY table_name, k.contype, k.conname`,
    [names],
  );
  // Row counts for this company only. The table names are interpolated, but
  // they come from DESCRIBED_TABLES above, never from a request.
  const counts = await db.query<{ table_name: string; rows: number }>(
    names.map((name) => `SELECT '${name}' AS table_name, count(*)::int AS rows FROM ${name} WHERE org_id = $1`).join(" UNION ALL "),
    [orgId],
  );
  const rowCounts = new Map(counts.rows.map((r) => [r.table_name, r.rows]));

  return names.map((name) => {
    const tableColumns = columns.rows.filter((r) => r.table_name === name);
    const tableConstraints = constraints.rows.filter((r) => r.table_name === name);
    return {
      name,
      description: tableColumns[0]?.description ?? null,
      rowsInYourCompany: rowCounts.get(name) ?? 0,
      columns: tableColumns.map((r) => r.column),
      primaryKey: tableConstraints.find((k) => k.kind === "p")?.columns ?? [],
      foreignKeys: tableConstraints
        .filter((k) => k.kind === "f")
        .map((k) => ({
          columns: k.columns,
          references: { table: k.ref_table ?? "", columns: k.ref_columns ?? [] },
          onDelete: ON_DELETE[k.on_delete],
        })),
      unique: tableConstraints.filter((k) => k.kind === "u").map((k) => k.columns),
      checks: tableConstraints.filter((k) => k.kind === "c").map((k) => k.definition),
    };
  });
}

/** One paragraph per table, for the text part of the result. */
export function summarizeTables(tables: Table[]): string {
  return tables
    .map((t) => {
      const columns = t.columns.map((c) => `${c.name} ${c.type}${c.nullable ? "" : " not null"}`).join(", ");
      const fks = t.foreignKeys.map((fk) => `(${fk.columns.join(", ")}) → ${fk.references.table} (${fk.references.columns.join(", ")})`);
      return [
        `${t.name}: ${t.rowsInYourCompany} row(s) in your company. ${t.description ?? ""}`.trim(),
        `  columns: ${columns}`,
        `  primary key: (${t.primaryKey.join(", ")})`,
        ...(fks.length > 0 ? [`  foreign keys: ${fks.join("; ")}`] : []),
        ...(t.unique.length > 0 ? [`  unique: ${t.unique.map((u) => `(${u.join(", ")})`).join(", ")}`] : []),
      ].join("\n");
    })
    .join("\n\n");
}
