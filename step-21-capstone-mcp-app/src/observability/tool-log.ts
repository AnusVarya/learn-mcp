import { ProtocolError } from "@modelcontextprotocol/server";
import type { Outcome } from "../audit/audit";
import { safeErrorFields } from "../db/safe-error";
import type { TenantContext } from "../tenant/context";
import { ERROR_TYPE, type ToolErrorType } from "./error-type";
import { currentTraceId } from "./spans";

// Step 17: one structured JSON log line per tool call, in Workers Logs.
//
// The audit log (step 16, public.audit_log) answers "who did what" for the
// company, kept in Neon. This line answers "what is going wrong right now"
// for you, the operator: it's in Workers Logs within seconds, searchable by
// any field, and still written when Neon itself is the problem. So the two
// overlap on purpose, and differ in what they keep:
//
//   field        example                         why it's safe to log
//   event        "tool.call"                     fixed
//   tool         "list_orders"                   a tool name
//   org_id       the company's ID                an ID; every log field starts with the company (AGENTS.md)
//   user_id      the user's ID                   an opaque ID, not a name or email
//   client       "claude.ai"                     only the host of the app's client ID
//   request_id   per request                     to find the request's other lines
//   trace_id     per trace                       to open the trace (OBSERVABILITY.md)
//   duration_ms  132
//   result       ok | error | confirmation_requested | failed
//   error_type   null | tool_error | forbidden | rate_limited | unavailable | database
//                | protocol:<code> | exception:<name or Postgres code>
//
// Never logged: arguments (they hold names, emails, CSV and free text; the
// audit log keeps a redacted summary of them), results, tokens, and error
// messages, which can quote row data.

export type ToolCallLine = {
  event: "tool.call";
  tool: string;
  org_id: string;
  user_id: string;
  client: string;
  request_id: string;
  trace_id?: string;
  duration_ms: number;
  result: Outcome;
  error_type: string | null;
};

/** The error type of a tool's result, if it's an error. */
export function errorTypeOfResult(result: unknown, outcome: Outcome): string | null {
  if (outcome !== "error") return null;
  const tagged = (result as { [ERROR_TYPE]?: ToolErrorType } | null)?.[ERROR_TYPE];
  return tagged ?? "tool_error";
}

/** The error type of something a tool threw: its kind, never its message. */
export function errorTypeOfThrown(error: unknown): string {
  if (error instanceof ProtocolError) return `protocol:${error.code}`;
  const fields = safeErrorFields(error);
  return `exception:${fields.kind === "postgres" ? fields.code : (fields.name ?? "Error")}`;
}

/** The app a call came from, as a host name only (client IDs are URLs such as https://claude.ai/...). */
export function clientHost(clientId: string): string {
  const host = URL.parse(clientId)?.hostname;
  return host ? host.slice(0, 100) : "registered-client";
}

/** Writes the line: console.log for ok, warn for a tool error, error for a failure. */
export function logToolCall(tenant: TenantContext, tool: string, durationMs: number, result: Outcome, errorType: string | null): ToolCallLine {
  const line: ToolCallLine = {
    event: "tool.call",
    tool,
    org_id: tenant.orgId,
    user_id: tenant.userId,
    client: clientHost(tenant.clientId),
    request_id: tenant.requestId,
    trace_id: currentTraceId(),
    duration_ms: Math.max(0, Math.round(durationMs)),
    result,
    error_type: errorType,
  };
  if (result === "failed") console.error(line);
  else if (result === "error") console.warn(line);
  else console.log(line);
  return line;
}
