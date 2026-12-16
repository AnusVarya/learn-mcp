import * as z from "zod";

// What every sales tool returns: rows of plain values, ready for a model to
// read or a widget to chart. Money comes back as numbers rounded to 2
// decimal places, counts as integers and dates as 'YYYY-MM-DD' text.

export const Value = z.union([z.string(), z.number(), z.null()]);
export const Row = z.record(z.string(), Value);
export type Row = z.infer<typeof Row>;

/** A small Markdown table for the text part of a result, cut at `maxRows`. */
export function markdownTable(rows: Row[], maxRows = 20): string {
  const first = rows[0];
  if (!first) return "(no rows)";
  const columns = Object.keys(first);
  const cell = (value: Row[string]) => (value === null ? "" : String(value).replaceAll("|", "\\|"));
  const lines = [
    `| ${columns.join(" | ")} |`,
    `| ${columns.map(() => "---").join(" | ")} |`,
    ...rows.slice(0, maxRows).map((row) => `| ${columns.map((c) => cell(row[c] ?? null)).join(" | ")} |`),
  ];
  if (rows.length > maxRows) lines.push(`(${rows.length - maxRows} more rows in structuredContent)`);
  return lines.join("\n");
}
