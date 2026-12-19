# Step 17 notes

Live `/mcp` URL: https://learn-mcp-step-17.anastoufiq-c.workers.dev/mcp

## Where this step runs

- **The second Cloudflare account**, as in step 16: `wrangler.jsonc` pins its `account_id`.
- **Its own resources, none shared with step 16:**
  - Worker `learn-mcp-step-17`.
  - D1 `learn-mcp-step-17-auth`, with the three auth migrations applied (remote and local).
  - KV `learn-mcp-step-17-config`.
  - Four queues `learn-mcp-step-17-*`.
  - Workflow `learn-mcp-step-17-generate-sales-report`.
  - Hyperdrive `learn-mcp-step-17-neon` and `learn-mcp-step-17-enterprise`.
  - Rate-limit namespaces 1701 to 1703 (step 16 uses 1601 to 1603, and an account shares them).
  - Neon branches `step-17` (deployed, from `step-16`) and `step-17-dev` (local, from `step-17`).
- **Secrets:** new `BETTER_AUTH_SECRET` and `CONFIRMATION_KEY`, not step 16's.
- **Data:** the sign-in database started empty, so I signed up again and seeded the new company with `npm run db:seed`.

## What step 17 added

| Change | Where |
| --- | --- |
| Test plan: unit, integration over MCP, cross-tenant, evals, manual pass, and what each catches that the others don't | below |
| Integration tests through the real front door: signed tokens for two people in two companies, sent to the Worker's own `fetch`, proving neither sees the other's orders and a token naming someone else's company gets a 403 | `test/front-door.test.ts` |
| A snapshot of the whole tool list (names, descriptions, scopes, annotations, schemas, widgets), so any change to what the model reads shows as a diff | `test/tool-contract.test.ts` |
| Unit tests for the widgets' logic, moved out of `main.tsx` into `data.ts` so it can be imported | `test/widget-data.test.ts`, `widgets/*/data.ts` |
| 30 eval prompts from a sales manager and staff, each with the expected tool, arguments and widget; `npm run evals` in two parts (choice only, and read-only through the MCP connector); a free CI test of the prompt set and the scorer | `evals/`, `scripts/evals.ts`, `scripts/eval-score.ts`, `test/eval-set.test.ts` |
| One structured JSON log line per tool call (tool, company, user, client, request, trace, duration, result, error type), never arguments, results or secrets | `src/observability/tool-log.ts`, `src/audit/audit.ts` |
| Workers Logs and traces on, query strings dropped from logged URLs; custom spans around each tool call, database transaction, queue send and batch, Workflow call and step, and the cron sweep | `wrangler.jsonc`, `src/observability/spans.ts` |
| Where to look when something breaks | `OBSERVABILITY.md` |
| The server's boundaries as five rules, and a check that searches the source for them | `ARCHITECTURE.md`, `scripts/check-architecture.sh` |
| CI on every push: architecture check, typecheck and the whole suite in the Workers runtime, against a Postgres container set up like Neon (the owner isn't a superuser, so row-level security applies). No Neon key needed | `.github/workflows/step-17.yml` |
| A secret scan for Anthropic API keys and the evals' token | `test/secrets.test.ts` |

## Test plan

| Layer | What it catches that the others don't |
| --- | --- |
| Unit tests | A broken function, in milliseconds and with no database: formatting, parsing a widget's data, scoring an eval, the date tokens |
| Integration tests over MCP (Workers runtime, a real Postgres) | Wrong SQL, broken row-level security, a leak between companies or people, a wrong annotation or scope, a replayable confirmation, a consumer that isn't idempotent, the protocol on the wire |
| Front door and tool-list snapshot | A break between the token check and the tools; a changed description or schema that would change which tool the model picks |
| Evals with a real model | Tools the model confuses, misread arguments ("last month"), descriptions that are right but misleading. Tracked as a score, because a model varies between runs |
| Manual pass in each client | How widgets look and work, how each client handles confirmations, differences between Claude and ChatGPT |

`npm test` passes locally, and the **step-17** workflow passes in CI on every push. The cross-tenant suite (`test/tenancy/`, `test/data-matrix.test.ts`, `test/front-door.test.ts`) is part of it.

## Architecture rules

Decided one at a time, from what the code already did:
1. Only `src/db/client.ts` imports `pg`, opens a transaction or calls `set_config`.
2. Only `src/tenant/keys.ts` builds `org:` keys and names; only `src/company/settings.ts` uses KV; only `src/state/user-state-stub.ts` gets a Durable Object.
3. Each secret is read in one place.
4. Nothing outside `src/tools/` imports from it, except `src/server.ts`.
5. No tool schema has a company or user ID field.

Three files broke rule 4 before it existed. I moved them in a separate commit before adding the rule: the order limits to `src/sales/order-limits.ts`, `untrusted()` to `src/shared/untrusted.ts`, and the error type to `src/observability/error-type.ts`.

The check on today's code:
```
Architecture check passed: 11 rules, no violations.
```

With a direct import of the database driver planted in `src/tools/list-orders.ts` (not committed, then undone):
```
FAIL  Rule 1a (only src/db/client.ts imports the database driver): src/tools/list-orders.ts:1:import { Client } from "pg"; // planted on purpose: the architecture check must fail
Architecture check FAILED. Fix the code, or change the rule in ARCHITECTURE.md and here in a separate change.
exit=1
```

It also fails, rather than passes, when a folder it depends on is missing, or when a rule's pattern finds nothing in the file that should match.

## Observability on the live server (19 December 2026)

Five tool calls, all logged as `tool.call` lines in Workers Logs:

| Time (PKT) | Client | Tool | Duration | Result |
|---|---|---|---|---|
| 18:24:33 | claude.ai | `list_orders` | 225 ms | ok |
| 18:25:06 | claude.ai | `get_sales_summary` | 92 ms | ok |
| 18:25:22 | claude.ai | `list_company_members` | 227 ms | ok |
| 18:28:19 | chatgpt.com | `list_orders` | 1,201 ms | ok |
| 18:28:44 | chatgpt.com | `get_sales_summary` | 1,193 ms | ok |

The trace of the ChatGPT `get_sales_summary` call (3.52 s in all):
```
POST /mcp                                  3.52 s
├─ d1 all / d1 all / d1 first              ~135 ms each   (sign-in and membership check)
├─ postgresql db.transaction               935 ms  → connect 935 ms
├─ ratelimit_run                           0 ms
├─ mcp.tool  (get_sales_summary, ok)       1.19 s
│   └─ postgresql db.transaction           1.19 s  → connect 1.19 s
└─ postgresql db.transaction               982 ms  → connect 982 ms   (after the tool, probably the audit write)
```
The `mcp.tool` span carries `mcp.tool.name`, `mcp.tool.result`, `tenant.org_id` and `enduser.id`.

**What it showed:** almost all of the time is opening the Postgres connection, not running queries. The ChatGPT call ran in Cloudflare's Melbourne data centre (`colo: MEL`), while the Claude calls took 92 to 227 ms in total. My guess is that each new connection crosses the distance to the Neon region. Not checked yet; Smart Placement may help.

The Worker's **Metrics** tab still showed "No data" right after the calls, while Logs and Traces already had them.

## Evals

**No Claude API key, so the automated run didn't happen.** `npm run evals` is written and tested: the scorer and the prompt set are checked in CI by `test/eval-set.test.ts`. It would run with a key and an access token in `.env` (see `evals/README.md`). Instead, as the checklist allows, all 30 prompts are typed by hand into both clients, with first-pass and final results in **`evals/manual-30.md`**. Widgets and confirmations are checked in **`evals/manual-pass.md`**.

Results: see `evals/manual-30.md` (totals copied here when the pass is done).

| | First pass | Final |
|---|---|---|
| Claude | | |
| ChatGPT | | |

### Tool-set review

Candidates from reading the tools, to confirm or drop with the manual results:
1. `update_company_settings.sales_threshold` is the large-order size, but the `sales.threshold_reached` event fires on the playbook's `monthly_revenue_target`. Proposal: rename the setting to `large_order_threshold`.
2. `get_sales_summary` and `answer_business_question` both answer monthly revenue, top products and top customers. Proposal: drop those three questions from `answer_business_question`.
3. `list_recent_events` and `list_orders` can both answer "what's new?". Proposal: `list_recent_events`' description owns that question.
4. `generate_sales_report` and `start_sales_report` start the same report (on purpose, for clients without Tasks). Proposal: keep both, and watch which one each client picks.
5. `create_order`, `open_order_form`, and the draft tools: three ways to order. Proposal: keep all three, with descriptions saying when to use each.
6. `compare_designs` and `describe_schema` are step 5 teaching tools. Proposal: remove them from this server.

Decisions: (to fill in after the manual pass)

## Practice

Practice:

## Reflection

<!-- Three lines in your own words. -->
- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
