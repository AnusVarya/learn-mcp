import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { CallToolResult, InputRequiredResult, McpServer, ServerContext } from "@modelcontextprotocol/server";
import * as z from "zod";
import { CONFIRMATION_NOTE, ConfirmationArgs } from "../confirm/confirm";
import { Refusal } from "../inventory/refusal";
import { untrusted } from "../shared/untrusted";
import { hasRole, type TenantContext } from "../tenant/context";
import { type WidgetName, widgetUri } from "../widgets/resources";
import { adminOnly, databaseFailed, toolError } from "./errors";
import { checkWriteLimit } from "./rate-limit";

// What every stock, supplier and order tool does around its own work, in one
// place, so none can forget a step: the write limit, then the role, then the
// work, with refusals and database failures turned into errors the model can
// recover from.

type ToolSpec<Input extends z.ZodObject> = {
  name: string;
  title: string;
  description: string;
  input: Input;
  output: z.ZodObject;
  /** read: any member, changes nothing. staff: any member, changes something. manager: managers only. */
  access: "read" | "staff" | "manager";
  /** Changes or replaces data that already exists, so it asks the person first. */
  destructive?: boolean;
  /** Asks only sometimes (a large stock count), so it still takes the confirmation arguments. */
  mayConfirm?: boolean;
  idempotent: boolean;
  /** The widget a host with MCP Apps shows for the result. Others get the text. */
  widget?: WidgetName;
  /** For the refusal a member gets: "only admins can ...". */
  forbidden?: string;
  run: (args: z.infer<Input>, ctx: ServerContext, raw: Record<string, unknown>) => Promise<CallToolResult | InputRequiredResult>;
};

export function inventoryTool<Input extends z.ZodObject>(server: McpServer, tenant: TenantContext, spec: ToolSpec<Input>): void {
  const confirms = spec.destructive === true || spec.mayConfirm === true;
  const write = spec.access !== "read";
  const config = {
    title: spec.title,
    description: spec.description + (confirms ? CONFIRMATION_NOTE : ""),
    inputSchema: confirms ? spec.input.extend(ConfirmationArgs) : spec.input,
    outputSchema: spec.output,
    annotations: {
      title: spec.title,
      readOnlyHint: !write,
      destructiveHint: spec.destructive === true,
      idempotentHint: spec.idempotent,
      openWorldHint: false,
    },
  };
  const handler = async (args: Record<string, unknown>, ctx: ServerContext) => {
    if (write) {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
    }
    if (spec.access === "manager" && !hasRole(tenant, "admin")) return adminOnly(spec.forbidden ?? "do this");
    try {
      const { confirmation: _confirmation, typed_confirmation: _typed, ...own } = args;
      return await spec.run(own as z.infer<Input>, ctx, args);
    } catch (error) {
      if (error instanceof Refusal) return toolError(error.message);
      if ((error as { code?: string }).code === "23505") {
        return toolError("Nothing was changed: one with that SKU or name already exists. Use it, or choose another.");
      }
      return databaseFailed(
        spec.name,
        error,
        write ? "Check whether it was saved before trying again with the same values." : "It's safe to try again in a moment.",
      );
    }
  };
  if (spec.widget) {
    registerAppTool(server, spec.name, { ...config, _meta: { ui: { resourceUri: widgetUri(spec.widget) } } }, handler);
  } else {
    server.registerTool(spec.name, config, handler);
  }
}

/**
 * A successful result: one line from the server, then the data, marked as
 * data because names and notes in it were typed by people.
 */
export function inventoryResult(summary: string, data: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: "text", text: `${summary}\n${untrusted("company inventory records", JSON.stringify(data))}` }],
    structuredContent: data,
  };
}

export const Limit = z.number().int().min(1).max(50).default(20).describe("How many to return.");
export const SkuCursor = z.string().max(120).optional().describe("next_cursor from the previous page.");
