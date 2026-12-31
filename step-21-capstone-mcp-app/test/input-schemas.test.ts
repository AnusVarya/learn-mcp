import { describe, expect, it } from "vitest";
import { connect } from "./helpers";

// Step 16: every tool's input is bounded (threat model R7, and book lesson
// 14.5). These tests read the JSON Schema each tool publishes in tools/list,
// which is exactly what the SDK validates arguments against before a tool
// runs, and fail on anything a caller could make arbitrarily large or
// arbitrarily shaped:
//
//   - a string with no maxLength (an enum or a const is bounded already);
//   - a number or integer with no minimum or no maximum;
//   - an array with no maxItems;
//   - an object that accepts properties it doesn't list.
//
// A new tool, or a new argument, can't ship unbounded: this fails first.

type JsonSchema = {
  type?: string | string[];
  enum?: unknown[];
  const?: unknown;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  maxItems?: number;
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  additionalProperties?: boolean | JsonSchema;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  allOf?: JsonSchema[];
};

/** Every place in `schema` that isn't bounded, as "path: what's missing". */
function unbounded(schema: JsonSchema, path: string): string[] {
  const problems: string[] = [];
  for (const branch of [...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? [])]) {
    problems.push(...unbounded(branch, path));
  }
  if (schema.enum !== undefined || schema.const !== undefined) return problems;
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  for (const type of types) {
    if (type === "string" && schema.maxLength === undefined) problems.push(`${path}: string without maxLength`);
    if (type === "number" || type === "integer") {
      if (schema.minimum === undefined && schema.exclusiveMinimum === undefined) problems.push(`${path}: number without a minimum`);
      if (schema.maximum === undefined && schema.exclusiveMaximum === undefined) problems.push(`${path}: number without a maximum`);
    }
    if (type === "array") {
      if (schema.maxItems === undefined) problems.push(`${path}: array without maxItems`);
      if (schema.items) problems.push(...unbounded(schema.items, `${path}[]`));
    }
    if (type === "object") {
      if (schema.additionalProperties !== false) problems.push(`${path}: object that accepts unlisted properties`);
      for (const [key, value] of Object.entries(schema.properties ?? {})) problems.push(...unbounded(value, `${path}.${key}`));
    }
  }
  return problems;
}

describe("every tool's input schema", () => {
  it("bounds every string, number and array, and accepts no unlisted property", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(0);
    const problems = tools.flatMap((tool) => unbounded(tool.inputSchema as JsonSchema, tool.name));
    await client.close();
    expect(problems).toEqual([]);
  });

  it("refuses an argument the schema doesn't list, before the tool runs", async () => {
    const client = await connect();
    // org_id is the classic one: a company named in the arguments must be refused, not ignored.
    const result = (await client.callTool({ name: "list_my_companies", arguments: { org_id: "someone-else" } })) as { isError?: boolean; content: Array<{ text?: string }> };
    await client.close();
    expect(result.isError).toBe(true);
    expect(result.content.map((c) => c.text).join(" ")).toMatch(/org_id|unrecognized|not allowed|additional/i);
  });
});
