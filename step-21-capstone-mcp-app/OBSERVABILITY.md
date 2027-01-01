# Logs and traces

Cloudflare dashboard, **Workers & Pages → the Worker → Observability**. Logs and traces are both on for staging and production, with query strings removed.

| Look for | Meaning |
| --- | --- |
| `event = "tool.call"` | One line per tool call: tool, `org_id`, `user_id`, app, `request_id`, `trace_id`, duration, result, `error_type` |
| `result = "failed"` | A bug: a tool threw |
| `error_type` | `tool_error`, `forbidden`, `rate_limited`, `plan_limit`, `unavailable`, `database` |
| `event = "audit.refused"` | Refused before a tool ran (no access, missing scope, rate limit) |
| `event = "billing.webhook"` | A Stripe event and what was done with it |
| `event = "confirm.misconfigured"` | `CONFIRMATION_KEY` is missing |
| `event = "reminders.stopped"` | A reminder run stopped: the person it acted for left the company |
| `event = "db.transaction"` | One per database transaction |
| Traces `mcp.tool`, `db.transaction` | Where the time went; open one with a line's `trace_id` |

Arguments, results, names, tokens and database error messages are never logged. Who did what is also in the `audit_log` table.
