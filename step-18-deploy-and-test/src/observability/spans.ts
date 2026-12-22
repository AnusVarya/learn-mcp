import * as workers from "cloudflare:workers";
import { safeErrorFields } from "../db/safe-error";

// Step 17: custom spans for Workers tracing (OpenTelemetry), around the work
// the platform can't see into on its own: a Postgres transaction over
// Hyperdrive, a queue send or batch, a Workflow call or step, and each tool
// call. Cloudflare already traces fetch(), KV, D1, Durable Object and other
// binding calls by itself (observability.traces in wrangler.jsonc); spans made
// here nest with those automatically, by async context, so a tool call's trace
// shows its own database transactions and queue sends underneath it.
//
// What a span may carry is what a log line may carry (OBSERVABILITY.md):
// IDs, names of tools, bindings, queues and steps, counts, durations and
// outcomes. Never an argument's value, a row, a token or an error's message
// from Postgres (which can quote row data): an exception is recorded with
// safeErrorFields, the same redaction the logs use.
//
// Spans cost nothing when tracing is off, and if the runtime has no tracing
// API at all, work simply runs without one.

export type SpanAttributes = Record<string, string | number | boolean | undefined>;
type Span = Parameters<Parameters<Tracing["enterSpan"]>[1]>[0];

/** The runtime's tracing API, or undefined where there is none. */
function tracingApi(): Tracing | undefined {
  const api = (workers as { tracing?: Tracing }).tracing;
  return typeof api?.enterSpan === "function" ? api : undefined;
}

/** Only attributes with a value: the API ignores undefined, but its types don't allow it. */
function defined(attributes: SpanAttributes): Record<string, string | number | boolean> {
  return Object.fromEntries(Object.entries(attributes).filter((entry): entry is [string, string | number | boolean] => entry[1] !== undefined));
}

/** Records a failure on `span` with only its safe fields (kind, Postgres code, redacted message). */
export function recordFailure(span: Span | undefined, error: unknown): void {
  if (!span) return;
  const fields = safeErrorFields(error);
  const name = fields.kind === "postgres" ? `postgres ${fields.code}` : (fields.name ?? "Error");
  span.recordException({ name, message: fields.message ?? fields.constraint ?? fields.table ?? name });
  span.setStatus({ code: "error", message: name });
}

/**
 * Runs `work` inside a span called `name` with `attributes`. A throw is
 * recorded on the span (safely) and passed on unchanged. `work` gets the span,
 * to add what it learns on the way, such as how many rows came back.
 */
export function inSpan<T>(name: string, attributes: SpanAttributes, work: (span: Span | undefined) => Promise<T>): Promise<T> {
  const tracing = tracingApi();
  if (!tracing) return work(undefined);
  let entered = false;
  try {
    return tracing.enterSpan(name, async (span) => {
      entered = true;
      span.setAttributes(defined(attributes));
      try {
        return await work(span);
      } catch (error) {
        recordFailure(span, error);
        throw error;
      }
    });
  } catch (error) {
    // The runtime couldn't start a span (none can be made here): do the work
    // without one rather than fail it. Anything thrown once the work had
    // started is the work's own error, and is passed on.
    if (entered) throw error;
    return work(undefined);
  }
}

/** The current trace's ID, to put in a log line so the line and its trace can be found from each other. */
export function currentTraceId(): string | undefined {
  const traceId = tracingApi()?.getActiveSpan()?.spanContext().traceId;
  return traceId && !/^0+$/.test(traceId) ? traceId : undefined;
}
