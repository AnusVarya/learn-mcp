import { isInputRequiredResult, type McpServer, ProtocolError } from "@modelcontextprotocol/server";
import { waitUntil } from "cloudflare:workers";
import { forTenant } from "../db/client";
import { logSafely } from "../db/safe-error";
import { inSpan, recordFailure } from "../observability/spans";
import { errorTypeOfResult, errorTypeOfThrown, logToolCall } from "../observability/tool-log";
import type { TenantContext } from "../tenant/context";

// Step 16: the audit log of tool calls (threat model R9, book lesson 18.16).
// Every tool call that reaches a tool writes one row to public.audit_log
// (migration 0018), for the caller's company: who (user ID and app), which
// tool, when, how long, how it ended, and a summary of the arguments.
//
// What never goes in: tokens, passwords, confirmation values, email addresses
// in full, names, free text or CSV. The summary keeps an argument's value only
// when its key is on SAFE_KEYS (IDs, dates, codes and numbers that identify a
// call without saying anything about a person). Everything else becomes its
// shape: "[text, 37 chars]", "[3 items]", or an email masked to "a***@client.pk".
//
// Calls refused before a tool runs (no token, wrong scope, rate limit) never
// reach this wrapper; index.ts logs those as "audit.refused" lines in Workers
// Logs, without the token.
//
// The row is written in the background (waitUntil), so a slow or unreachable
// Neon never delays or fails the call itself; a write that fails is logged.

/** How a call ended. */
export type Outcome = "ok" | "error" | "confirmation_requested" | "failed";

/** Arguments whose values are kept as they are: IDs, dates, codes, numbers and choices. Nothing personal. */
const SAFE_KEYS: ReadonlySet<string> = new Set([
  "run_id", "import_id", "document_id", "question", "comparison", "design",
  "from", "to", "order_date", "after_row", "limit", "cursor", "role",
  "currency", "fiscal_year_start_month", "sales_threshold", "monthly_revenue_target", "confirm",
]);

/** Arguments that are secrets, or answers to a confirmation: only whether they were there. */
const SECRET_KEYS: ReadonlySet<string> = new Set(["confirmation", "typed_confirmation", "secret", "password", "token"]);

const EMAIL = /^([^@\s])[^@\s]*@([^@\s]+)$/;

/** One argument's value, as the log may hold it. */
function summariseValue(key: string, value: unknown): unknown {
  if (value === undefined) return undefined;
  if (SECRET_KEYS.has(key)) return "[present]";
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (typeof value === "string") {
    const email = EMAIL.exec(value);
    if (email) return `${email[1]}***@${email[2]}`; // whose account, without the full address
    if (SAFE_KEYS.has(key) && value.length <= 64) return value;
    return `[text, ${value.length} chars]`;
  }
  if (Array.isArray(value)) return `[${value.length} items]`;
  return "[object]";
}

/** The arguments with nothing secret or personal left in them. Exported for the tests. */
export function summariseArgs(args: unknown): Record<string, unknown> {
  if (typeof args !== "object" || args === null) return {};
  const summary: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args as Record<string, unknown>).slice(0, 20)) {
    const kept = summariseValue(key, value);
    if (kept !== undefined) summary[key.slice(0, 64)] = kept;
  }
  return summary;
}

/** How a tool's result ended, for the log. Exported for the tests. */
export function outcomeOf(result: unknown): Outcome {
  if (isInputRequiredResult(result as never)) return "confirmation_requested";
  const r = result as { isError?: boolean; structuredContent?: { confirmation_required?: boolean } } | undefined;
  if (r?.isError === true) return r.structuredContent?.confirmation_required === true ? "confirmation_requested" : "error";
  return "ok";
}

/** What one row says. */
export type AuditEntry = {
  tool: string;
  outcome: Outcome;
  args_summary: Record<string, unknown>;
  duration_ms: number;
};

/** Writes one row for `tenant`'s company. Never throws: the call it describes has already happened. */
export async function recordToolCall(tenant: TenantContext, entry: AuditEntry): Promise<void> {
  try {
    await forTenant(
      tenant,
      (db) =>
        db.query(
          `INSERT INTO audit_log (org_id, user_id, client_id, tool, outcome, args_summary, duration_ms, request_id)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
          [
            tenant.orgId,
            tenant.userId,
            tenant.clientId.slice(0, 300),
            entry.tool,
            entry.outcome,
            JSON.stringify(entry.args_summary),
            Math.max(0, Math.round(entry.duration_ms)),
            tenant.requestId,
          ],
        ),
      { write: true },
    );
  } catch (error) {
    logSafely(`audit: couldn't record ${entry.tool}`, error);
  }
}

/** Runs `work` after the response, where the runtime allows it; it's already started either way. */
function inBackground(work: Promise<void>): void {
  try {
    waitUntil(work);
  } catch {
    // No request to attach it to (a test calling the handler directly): it still runs.
  }
}

/** The answer a client gets when a tool throws something unexpected: no detail, which stays in the logs. */
const FAILED = {
  isError: true,
  content: [
    {
      type: "text" as const,
      text: "Something went wrong on the server, so this may not have finished. Check with a read tool before trying again.",
    },
  ],
};

/**
 * Wraps every tool registered on `server` from now on: it times the call,
 * writes its audit row, and turns an unexpected throw into a plain error
 * whose detail stays in the (redacted) logs instead of reaching the client.
 * Protocol errors the SDK means to send (bad arguments, a task problem) are
 * recorded and passed on unchanged. Call it right after enforceToolScopes.
 */
export function auditToolCalls(server: McpServer, tenant: TenantContext): void {
  const register = server.registerTool.bind(server) as (name: string, config: object, ...rest: unknown[]) => unknown;
  const audited = (name: string, config: object, ...rest: unknown[]) => {
    const callback = rest.at(-1);
    if (typeof callback !== "function") return register(name, config, ...rest);
    // Step 17: each call also runs in its own span ("mcp.tool", so its
    // database, queue and Workflow spans nest under it) and writes one
    // structured log line (src/observability/tool-log.ts).
    const wrapped = (...callArgs: unknown[]) =>
      inSpan("mcp.tool", { "mcp.tool.name": name, "tenant.org_id": tenant.orgId, "enduser.id": tenant.userId }, async (span) => {
        const started = Date.now();
        const args = callArgs.length > 1 ? callArgs[0] : {};
        const record = (outcome: Outcome, errorType: string | null) => {
          const duration = Date.now() - started;
          inBackground(recordToolCall(tenant, { tool: name, outcome, args_summary: summariseArgs(args), duration_ms: duration }));
          logToolCall(tenant, name, duration, outcome, errorType);
          span?.setAttributes({ "mcp.tool.result": outcome, ...(errorType ? { "error.type": errorType } : {}) });
        };
        try {
          const result: unknown = await (callback as (...a: unknown[]) => unknown)(...callArgs);
          const outcome = outcomeOf(result);
          record(outcome, errorTypeOfResult(result, outcome));
          return result;
        } catch (error) {
          record("failed", errorTypeOfThrown(error));
          if (error instanceof ProtocolError) throw error; // inSpan records it on the way out
          recordFailure(span, error);
          logSafely(`${name} threw`, error);
          return FAILED;
        }
      });
    return register(name, config, ...rest.slice(0, -1), wrapped);
  };
  server.registerTool = audited as McpServer["registerTool"];
}
