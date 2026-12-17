// A small CSV reader for bulk_import_orders (RFC 4180): fields separated by
// commas, records by line breaks (\n or \r\n), and a field in double quotes
// may hold commas, line breaks and doubled quotes (""). About 60 lines, so no
// dependency: a learner can read every rule it applies.
//
// It only splits text into fields. What the fields must contain is checked by
// src/imports/plan.ts (the shape of the file) and, later, by the queue
// consumer (whether each row makes a valid order).

export type CsvResult = { ok: true; records: string[][] } | { ok: false; error: string };

export function parseCsv(text: string): CsvResult {
  // Spreadsheet programs often start a UTF-8 file with a byte order mark.
  const s = text.startsWith("﻿") ? text.slice(1) : text;
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let inQuotes = false;
  let line = 1; // for error messages
  let quoteOpenedOn = 0;
  let i = 0;

  while (i < s.length) {
    const c = s.charAt(i);
    if (inQuotes) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"'; // a doubled quote is one quote inside the field
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        const next = s.charAt(i); // "" at the end of the text
        if (next !== "" && next !== "," && next !== "\n" && next !== "\r") {
          return { ok: false, error: `Line ${line}: a closing quote must be followed by a comma or the end of the line.` };
        }
        continue;
      }
      if (c === "\n") line++;
      field += c;
      i++;
      continue;
    }
    if (c === '"') {
      if (field.length > 0) {
        return {
          ok: false,
          error: `Line ${line}: a quote can only start a field. Put the whole field in quotes and double any quotes inside it.`,
        };
      }
      inQuotes = true;
      quoteOpenedOn = line;
      i++;
      continue;
    }
    if (c === ",") {
      record.push(field);
      field = "";
      i++;
      continue;
    }
    if (c === "\r" || c === "\n") {
      record.push(field);
      records.push(record);
      record = [];
      field = "";
      i += c === "\r" && s[i + 1] === "\n" ? 2 : 1;
      line++;
      continue;
    }
    field += c;
    i++;
  }
  if (inQuotes) return { ok: false, error: `Line ${quoteOpenedOn}: a quoted field is never closed.` };
  // The last record, when the text doesn't end with a line break.
  if (field.length > 0 || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  // Blank lines (often one at the end) aren't rows.
  return { ok: true, records: records.filter((r) => !(r.length === 1 && r[0]!.trim() === "")) };
}
