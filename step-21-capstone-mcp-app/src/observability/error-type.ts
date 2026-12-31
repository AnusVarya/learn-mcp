// What kind of error a tool's result is, for the tool-call log line
// (tool-log.ts). Tools set it through toolError (src/tools/errors.ts). It's
// kept under a symbol, which JSON leaves out, so the client never sees it:
// the model reads the text.
//   tool_error    the default: the request can't be done as asked (bad input, nothing found, not allowed by a rule)
//   forbidden     the caller's role doesn't allow it
//   rate_limited  a per-person limit was reached
//   unavailable   something this server depends on didn't answer (the rate limiter, Workers AI)
//   database      the business database failed
//   plan_limit    the company used up this month's units
// It lives here, not in src/tools/, because nothing outside tools/ may import
// from tools/ (ARCHITECTURE.md, rule 4).

export type ToolErrorType = "tool_error" | "forbidden" | "rate_limited" | "unavailable" | "database" | "plan_limit";
export const ERROR_TYPE: unique symbol = Symbol("stockroom.errorType");
