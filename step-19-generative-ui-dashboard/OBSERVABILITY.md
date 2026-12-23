# Observability: where to look when something breaks

This server (`learn-mcp-step-19`) leaves three kinds of evidence. Start with the one that fits the question:

| Question | Look in | Kept |
|---|---|---|
| What's going wrong right now, and for whom? | **Workers Logs** (Cloudflare dashboard → Workers & Pages → `learn-mcp-step-19` → **Observability**), or `npx wrangler tail` | In the dashboard, for your plan's retention |
| Why was this one call slow, or where did it fail? | **Traces**, from the same Observability page | As above |
| Who did what in a company, and when? | **The audit log**, `public.audit_log` in Neon (step 16) | Until you delete it |

Everything here was set up in step 17:

- `wrangler.jsonc` turns on Workers Logs (with invocation logs) and traces, both sampled at 1 (everything), and drops query strings from logged URLs, because the OAuth redirects carry authorization codes in them.
- `src/observability/tool-log.ts` writes one structured JSON line per tool call.
- `src/observability/spans.ts` adds custom spans around the work Cloudflare can't see into by itself.

## What is never in a log line or a span

No tokens, passwords, API keys or confirmation values. No tool arguments: they hold names, emails, CSV and free text. The audit log keeps a redacted summary of them instead. No rows, and no Postgres error messages, which can quote row data: only the error's code, table and constraint (`src/db/safe-error.ts`). Emails are masked or replaced with `[email]`. IDs (company, user, request, report, import) are logged, because they identify a call without saying anything about a person. `test/observability.test.ts` and `test/secrets.test.ts` check this.

## The log lines

Every line is a JSON object with an `event` field, so you can filter and group by any field in the dashboard's query builder.

**`tool.call`**: one per tool call, written by the audit wrapper (`src/audit/audit.ts`) that every tool goes through.

| Field | Meaning |
|---|---|
| `tool` | The tool's name |
| `org_id`, `user_id` | The company and the person, as IDs |
| `client` | The app's host: `claude.ai`, `chatgpt.com`, or `registered-client` for the MCP Inspector |
| `request_id` | Shared by every line of the same request |
| `trace_id` | Opens the request's trace (when tracing sampled it) |
| `duration_ms` | How long the tool took |
| `result` | `ok`; `error` (the tool answered with an error the model can act on); `confirmation_requested` (it's waiting for the person to confirm); `failed` (it threw, and the client was told "Something went wrong on the server") |
| `error_type` | `null` unless it went wrong. For `error`: `tool_error` (can't be done as asked), `forbidden` (the role doesn't allow it), `rate_limited`, `unavailable` (the rate limiter or Workers AI didn't answer) or `database`. For `failed`: `exception:<name or Postgres code>` or `protocol:<code>` |

`ok` lines are written with `console.log`, `error` with `console.warn` and `failed` with `console.error`, so the dashboard's level filter works too.

**The other lines**, by where they come from:

| Event | Written when |
|---|---|
| `audit.refused` | A request was refused before any tool ran: `reason` is `insufficient_scope`, `rate_limited`, `auth_rate_limited` or `registration_redirect_not_loopback` (`src/index.ts`) |
| `db.transaction` | Every database transaction: which company and which database (shared or dedicated) it went to |
| `confirm.refused`, `confirm.misconfigured` | A confirmation was replayed, expired, forged, or `CONFIRMATION_KEY` is missing |
| `import.refused`, `import.not_found`, `import.dead_lettered`, `import.unreadable`, `queue.unknown` | The order-import queue (step 12) |
| `events.delivery`, `events.delivery_failed`, `events.gave_up`, `events.callback_refused`, `events.subscriber_gone`, `events.sweep`, `events.identity_refused`, `events.unreadable` | Events (step 15) |
| `report.not_found` | A report's Workflow run found no report row |
| `skill.read` | A skill file was read |
| A message plus `{ kind, code, table, … }` | `logSafely`: something failed, with only the error's safe fields, such as `remove_member failed {kind: "postgres", code: "42501"}` |

## The spans

Cloudflare traces `fetch`, KV, D1, Durable Object, queue and Workflow binding calls by itself. These spans are ours, and the platform's nest inside them:

| Span | Around | Attributes |
|---|---|---|
| `mcp.tool` | Each tool call | `mcp.tool.name`, `tenant.org_id`, `enduser.id`, `mcp.tool.result`, `error.type` |
| `db.transaction` | Each Postgres transaction over Hyperdrive, connecting included | `db.system.name`, `db.namespace` (the Hyperdrive binding), `db.transaction.write`, `tenant.org_id` |
| `queue.send` | Sending an import's or events' messages | `messaging.destination.name`, `messaging.batch.message_count` |
| `queue.consume` | Each batch a queue delivers | The same |
| `cron.sweep_outboxes` | The hourly event sweep | `cron.schedule` |
| `workflow.create`, `workflow.status`, `workflow.send_event`, `workflow.terminate` | Each call to the Workflows API | `workflow.name`, `workflow.instance_id` (the report's ID) |
| `workflow.step` | The work inside each saved step of the report Workflow | `workflow.step.name`, `workflow.instance_id`, `tenant.org_id` |

A span that failed carries the exception, with only its safe fields, and status `error`.

## When something breaks

**A user sees "Something went wrong on the server".**
In Logs, filter `event = "tool.call"` and `result = "failed"`. `error_type` tells you the kind. Filter by its `request_id` to see the request's other lines (the `logSafely` line just before it has the error's fields), or open its `trace_id` to see which span failed.

**Claude or ChatGPT can't connect, or keeps asking to reconnect.**
Filter `event = "audit.refused"`. `insufficient_scope` means the connection was allowed fewer scopes than the tool needs: reconnect and allow them. A 401 with no line is a missing, expired or wrong-audience token: check that `PUBLIC_URL` matches the deployed URL. A removed member gets a 403 ("no longer a member") on every request.

**One tool is slow.**
In Traces, filter the root span or `mcp.tool` by `mcp.tool.name` and sort by duration. If most of the time is in `db.transaction`, look at the Hyperdrive config's dashboard and at Neon (the compute may have been asleep: the first query after a pause is slow). A slow `fetch` under `find_products` or `search_sales_policy` is Workers AI.

**Database errors** (`error_type = "database"`, or `exception:<code>`):

| Code | Usually means |
|---|---|
| `42501` | Permission denied: row-level security or the `stockroom_app` role's rights. A migration that added a table without a policy, or a query outside `forTenant` |
| `25006` | A write in a read-only transaction: the tool calls `forTenant` without `{ write: true }` |
| `57014` | The statement timeout: a query that needs an index (`npm run db:sql` with `EXPLAIN`) |
| `23505` | A duplicate key: usually a retried write that wasn't idempotent |
| `53300`, or "Couldn't connect to Postgres" lines | Too many connections, or Neon unreachable: check Neon's status and the Hyperdrive config |

**An import never finishes.**
`get_import_status` shows which rows have no result. In Logs, filter `event` starting with `import.`. In the Cloudflare dashboard, **Queues** → `learn-mcp-step-19-order-imports` shows the backlog, and messages in `…-order-imports-dlq` ran out of retries. The `queue.consume` traces show each attempt.

**Events don't arrive.**
Filter `event` starting with `events.`. `events.callback_refused` names a host that isn't in `EVENT_CALLBACK_HOSTS`. `events.delivery_failed` and `events.gave_up` show deliveries that failed or ran out of retries (`learn-mcp-step-19-events-dlq`). If events were saved but never published, the hourly `cron.sweep_outboxes` publishes them.

**A sales report is stuck.**
`get_report_status` says which step it's on. The report's ID is its Workflow run's ID: open **Workflows** → `learn-mcp-step-19-generate-sales-report` → that instance to see each step, its retries and its error. The `workflow.step` spans show how long each step's database work took.

**Only one company has a problem.**
Filter every query above by `org_id` (log lines) or `tenant.org_id` (spans). `db.transaction` lines show whether that company's queries went to the shared or the dedicated database.

**Too many 429s.**
`error_type = "rate_limited"` (per person, in tools) or `audit.refused` with `rate_limited` (all `/mcp` requests) or `auth_rate_limited` (sign-in, per network). The limits are in `wrangler.jsonc` (`ratelimits`) and `src/tools/rate-limit.ts`.

## Locally and from the terminal

- `npm run dev` prints every log line in the terminal. Read traces on the deployed Worker, in the dashboard.
- `npx wrangler tail learn-mcp-step-19 --format json` streams the deployed server's logs. Pipe it to a file, then search it with `grep '"tool.call"'`.
- To send logs and traces to another tool (Grafana, Honeycomb, Datadog), add an OpenTelemetry (OTLP) destination in the dashboard and list it under `observability.logs.destinations` or `observability.traces.destinations` in `wrangler.jsonc`.

## Changing what's logged

Add a field to a log line or a span only if it would be safe to show anyone who can read the logs: an ID, a name of something in the code, a count, a duration or an outcome. Then add an assertion to `test/observability.test.ts`. If traffic grows, lower `head_sampling_rate` for traces first: logs are where the alerts come from.
