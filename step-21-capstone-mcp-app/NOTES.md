# Step 21: Stockroom Inventory

**Live `/mcp` URL:** https://learn-mcp-step-21-staging.anastoufiq-d.workers.dev/mcp (staging; production not deployed)

Design agreed on 2026-12-31. Built so far: sign-in, companies and roles, company settings, member tools, confirmations, audit log, rate limits, the product, stock, supplier and purchase-order tables and tools, and the stock table, reorder form, purchase-order card and dashboard widgets, self-serve billing with the plan widget, and the purchase-order Workflow with its reminders. Stripe has only been faked in tests.

## Client needs (from the interview)

| Question | Answer |
| --- | --- |
| What goes wrong day to day? | Purchase-order approvals and deliveries stall |
| Who buys it? | Many small companies, signing up and paying themselves |
| How is an order written? | All at once, from a reorder form |
| Where is stock kept? | One stockroom |
| May a manager approve their own order? | Yes, and it is logged |

## Architecture

One stateless Worker at `/mcp`. Better Auth with D1 for sign-in and companies. Neon (new project or branch) for business data, through Hyperdrive with query caching off. React widgets. A Workflow for approval and delivery chasing. Stripe (test mode) for plans. Staging and production.

```mermaid
flowchart TB
  U["Staff and manager"] --> C["Claude or ChatGPT"]
  C -->|"OAuth sign-in, then MCP"| W["Cloudflare Worker: /mcp"]
  W -.->|"four widgets"| C
  W --> D[("D1: users, companies, roles, tokens")]
  W --> S1["Durable Object: write limit, used confirmations"]
  W --> S2["Durable Object: usage count per company"]
  W -->|"Hyperdrive, company set per transaction"| N[("Neon Postgres: business data, row-level security")]
  U -->|"browser"| B["/billing page"]
  B --> W
  W -->|"Checkout and portal"| P["Stripe, test mode"]
  P -->|"signed webhook"| W
  W --> F["Workflow: one run per order"]
  F -->|"reminders"| N
  W --> L["Workers Logs, traces, audit_log"]
```

The diagram shows what is built.

## Tenants and roles

Each company is a Better Auth organization. The company and role come from the verified token and D1 on every request, never from tool input.

| Role | Stored as | Can do |
| --- | --- | --- |
| Staff | `member` | Read, record stock, create purchase orders, receive deliveries |
| Manager | `admin` | All of that, plus products, suppliers, prices, approvals, cancellations, team and plan |

## Neon tables

Every table has `org_id` in its primary and foreign keys, with row-level security forced.

| Table | Holds |
| --- | --- |
| `company_settings` | Currency, time zone |
| `categories` | Product groups |
| `products` | SKU, name, unit, reorder point and quantity, archived flag |
| `suppliers` | Contact, lead time, payment terms, notes |
| `supplier_products` | Supplier code, unit cost, minimum order, preferred flag |
| `stock_movements` | Append-only receipts, issues and count adjustments, with who, why and a request key |
| `purchase_orders` | Supplier, status, expected date, creator, approver |
| `purchase_order_lines` | Product, quantity, unit cost at time of order |
| `purchase_order_reminders` | Order, kind (approval or delivery), when raised, when resolved |
| `audit_log` | Who changed what, including self-approval |
| `company_billing`, `checkout_sessions`, `stripe_events` | The plan, the Stripe subscription behind it, and events already processed |

Stock on hand is the sum of movements, through a `security_invoker` view so row-level security still applies. Order status: draft (awaiting approval), approved, sent, partly received, received; or cancelled.

## Tools

RO = read-only, D = destructive (changes existing data), I = safe to repeat. `openWorldHint` is false except on `upgrade_plan`, which calls Stripe.

| Tool | Role | RO | D | I |
| --- | --- | --- | --- | --- |
| `find_products`, `get_product`, `list_suppliers`, `list_purchase_orders` | Staff | yes | no | yes |
| `get_stock_levels`, `get_purchase_order`, `open_reorder_form`, `show_inventory_dashboard` (widgets) | Staff | yes | no | yes |
| `record_stock_movement`, `record_stock_count` | Staff | no | no | yes, request key |
| `create_purchase_order`, `receive_purchase_order` | Staff | no | no | yes, request key |
| `create_product`, `create_supplier` | Manager | no | no | yes, unique SKU or name |
| `update_product`, `update_supplier`, `set_supplier_price` | Manager | no | yes | yes |
| `approve_purchase_order`, `mark_purchase_order_sent`, `cancel_purchase_order` | Manager | no | yes | yes |
| `list_my_companies`, `get_company_settings` | Staff | yes | no | yes |
| `list_company_members` | Manager | yes | no | yes |
| `invite_member` | Manager | no | no | yes |
| `update_company_settings` | Manager | no | yes | yes |
| `remove_member` | Manager | no | yes | yes |
| `get_my_plan` (widget) | Staff | yes | no | yes |
| `upgrade_plan` | Manager | no | no | no |

`update_company_settings`, `remove_member`, `update_product`, `update_supplier`, `set_supplier_price`, approving, marking sent and cancelling ask for confirmation, with a two-call fallback. So does a stock count that differs from the recorded stock by more than 10 units. Errors say how to recover.

## Widgets

| Widget | Opened by | Typical ask |
| --- | --- | --- |
| Stock table | `get_stock_levels` | "What's running low?" |
| Reorder form (submits to `create_purchase_order`) | `open_reorder_form` | "Reorder from Indus" |
| Purchase-order card, with reminders | `get_purchase_order` | "Where is PO 14?" |
| KPI dashboard: stock value, low items, open and late orders, movement trend, "Needs attention" | `show_inventory_dashboard` | "How's the stockroom doing?" |
| Plan and usage (with billing) | `get_my_plan` | "What plan are we on?" |

### How the model picks a screen

The server's instructions and each tool's description route by intent. Check these in Claude and ChatGPT; none has been tried there yet.

| The user says | Expected tool |
| --- | --- |
| "What's running low?" / "How much rice have we got?" | `get_stock_levels` |
| "Reorder from Indus Foods" / "We need more oil" | `open_reorder_form` |
| "Where is PO 2?" | `get_purchase_order` |
| "How's the stockroom doing?" / "What needs my attention?" | `show_inventory_dashboard` |
| "Who sells OIL-5L and for how much?" | `get_product` (text, no screen) |
| "Which orders did we send to Margalla?" | `list_purchase_orders` (text, no screen) |

The widgets call tools only for reads, creating a draft order and receiving a delivery. Approving and marking sent put a fixed message in the chat, so the confirmation is answered there.

## Core rows

| Core row | How |
| --- | --- |
| Remote server, good tools | Tools above on Workers |
| Sign-in, many companies | Better Auth organization plugin, two roles, row-level security |
| Tenant isolation | Tenant-scoped keys, object names and Workflow runs; cross-tenant test suite with two sample companies |
| Business data | Neon tables above, 3NF |
| Screens in the chat | Widgets above, chosen from intent |
| Safe against attack | Threat model, token audience checks, scopes plus role checks, confirmations, injection test on supplier and order notes |
| Proven and observable | Unit and integration tests, eval set, logs and traces, `VERIFICATION.md` at four levels |
| Production | Staging and production, CI/CD, release checklist with rollback |
| A price | Suggested under "Suggested monthly price"; you decide |

## Extras chosen

### Workflows: approval and delivery chase

- **Need:** approvals and deliveries stall.
- **Why not simpler:** a status column shows where an order is but does not act when nobody looks. A Workflow waits for each event and records a reminder or escalation when the wait times out.
- **Built:** `src/inventory/order-workflow.ts`, `order-runs.ts`, `reminders.ts` and migration 0008. One run per order, started when it is created. An unapproved order gets a reminder after 2 days and an escalation after 4. An approved or sent order gets a reminder once its expected date has passed. Reminders show on the order card and dashboard, and are resolved when the order moves on. It never approves, sends or receives.
- **Who it acts for:** each run carries the company, user and request IDs. Before recording a reminder it checks that person is still a member; if not, it stops.
- **Limits:** it cannot push a message into a chat. An order created before this was deployed (including sample data) gets a run only when its status next changes. A run ends after 90 idle days.
- **Running cost:** Free plan 3,000 steps a day; paid 500,000 a month, then $0.80 per 100,000. Estimate (assumed, not measured): 100 companies x 100 orders x 10 steps = 100,000 steps a month.

### Self-serve billing

- **Need:** many small companies sign up and pay themselves.
- **Why not simpler:** manual invoices and hand-set limits do not scale to many small accounts.
- **Design:** as step 20: plans per company, limits checked on every call, Stripe test-mode checkout outside the chat. Usage is counted in step 20's Durable Object.
- **Built:** `src/billing/`, `src/usage/`, migration 0007, the `/billing` page, `/stripe/webhook`, `get_my_plan` with its card, and `upgrade_plan`. Each tool call costs 1 unit; `get_my_plan`, `upgrade_plan` and `list_my_companies` are free. A widget that reloads its data spends a unit too. A call that ends in an error or a confirmation question gets its unit back.
- **Left out from step 20:** the "this uses a large share of your plan" confirmation and the stop-queued-work check, because this server has no large or queued jobs.
- **Plans (step 20's numbers, not yet priced for this client):** Free $0 and 100 units a month, Team $19 and 3,000, Business $79 and 20,000. Change them in `src/billing/plans.ts`.
- **Running cost:** nothing in test mode. Live, on the $19 Team plan with a US card, about $0.98 per company a month (2.9% + 30c, plus 0.7% Billing fee). Check that Stripe can pay out to the seller's country.

### Shared running costs

Workers Paid from $5 a month per account. Neon Launch $0.106 per CU-hour and $0.35 per GB-month (a 0.25 CU database awake all month is about $19 of compute).

Sources, checked 2026-12-31: [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/), [Workflows pricing change](https://developers.cloudflare.com/changelog/post/2026-07-07-workflows-billing-updates/), [Neon plans](https://neon.com/docs/introduction/plans), [Stripe pricing](https://stripe.com/us/payments/pricing), [Stripe Billing fee](https://stripe.com/en-gb-sg/pricing).

## Extras left out

| Extra | Why the client does not need it |
| --- | --- |
| Resources and prompts | No need for reference documents or starter prompts was raised |
| Company SSO | Small companies, none asking for their own sign-in |
| Dedicated database | No enterprise customer |
| Search by meaning | Nobody asks questions of supplier documents |
| KV cache | Neon reads are enough at this size |
| Skill and playbook | No fixed weekly review routine |
| Durable Object drafts | Orders are written in one go |
| Queues for CSV import | No large files |
| Tasks | No long-running report |
| Events | Claude's app, a primary client, cannot receive them yet; the "Needs attention" list covers reminders |
| Directory listing | How customers will find the product has not come up |

Tasks, Events and Skills are not chosen, so no extension fallbacks are needed. Clients without MCP Apps get each tool's text and structured result. Clients without elicitation get the two-call confirmation.

## Still to decide

- Whether the plan prices and limits above are right
- Whether the reminder timings (2 and 4 days) suit the client
- Whether 10 units is the right limit for a "large" count adjustment (`LARGE_ADJUSTMENT` in `src/inventory/stock.ts`)

## Create the databases

Run these in your own terminal, in this folder. Keep passwords and connection strings out of chat and git.

1. `npm install`
2. Neon: create a new project (or a branch for step 21) in the Neon console, with two branches: one for dev, one for production.
3. Copy `.env.example` to `.env`. Fill `MIGRATE_DATABASE_URL` (dev branch, owner role, direct) and a new `CONNECTOR_PASSWORD`.
4. `npm run db:migrate`, then `npm run db:connector-password`. Then fill `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` with the `stockroom_app` login.
5. Copy `.dev.vars.example` to `.dev.vars` and set new values for both secrets.
6. `npm run d1:migrate:dev`, then `npm run dev`. `npm test` also needs `NEON_API_KEY` and `NEON_PROJECT_ID` (or `TEST_DATABASE_URL`) in `.env`.

## Set up billing (Stripe test mode)

Keys go in your own files and terminal, never in chat or git.

1. `npm install` (adds `stripe`), then `npm run db:migrate` (adds migration 0007).
2. Put your test secret key (`sk_test_...`) in `.env` and run `npm run stripe:setup`. Put the same key in `.dev.vars`.
3. In the Stripe dashboard (test mode), save the customer portal settings once, so "Manage subscription" opens.
4. Local webhook: `stripe listen --forward-to localhost:8787/stripe/webhook`, and put the `whsec_...` it prints in `.dev.vars`.
5. Production: in Stripe, add the endpoint `https://learn-mcp-step-21.anastoufiq-d.workers.dev/stripe/webhook` for `checkout.session.completed`, `customer.subscription.updated` and `customer.subscription.deleted`. Then `npx wrangler secret put STRIPE_SECRET_KEY --env production` and the same for `STRIPE_WEBHOOK_SECRET`.

## Sample data

`scripts/sample-data.ts` holds two made-up companies that share a SKU and a supplier name on purpose.

1. With `npm run dev` running, sign in and create two companies.
2. Read their IDs: `npx wrangler d1 execute AUTH_DB --local --command "select id, name from organization"`
3. `npm run seed -- <first id> <second id>`. It uses `MIGRATE_DATABASE_URL` from `.env`, so it fills the dev branch. A company that already has products is left as it is.

`test/isolation.test.ts` seeds the same two companies and checks that neither can read or change the other's data, through every inventory tool and in SQL.

Production, when you are ready to deploy:

1. `npx wrangler d1 create learn-mcp-step-21-auth`. Put the ID it prints in `wrangler.jsonc`, in place of `create-step-21-d1-auth`. If it offers to add the binding for you, answer no.
2. Copy `.env.production.example` to `.env.production`, fill it for the production branch, then `npm run db:migrate:production` and `npm run db:connector-password:production`.
3. `npx wrangler hyperdrive create learn-mcp-step-21-neon --connection-string="<stockroom_app direct string>" --caching-disabled true`. Put the ID in place of `create-step-21-hyperdrive-neon`.
4. `npm run d1:migrate:production`, then `npm run deploy`.
5. `npx wrangler secret put BETTER_AUTH_SECRET --env production`, and the same for `CONFIRMATION_KEY`.

## Note on the Durable Object

`UserState` stays. It holds only each person's write limit and used confirmations; this is not the "drafts" extra.

## Environments and CI/CD

| | Dev | Staging | Production |
| --- | --- | --- | --- |
| Worker | `npm run dev` | `learn-mcp-step-21-staging` | `learn-mcp-step-21` |
| Data | dev branch | staging branch, made-up data only | production branch |

`.github/workflows/step-21.yml` tests every push. Deploys are off until the repository variable `STEP_21_DEPLOY` is `true`. See `RELEASE-CHECKLIST.md`.

**Check first:** `wrangler.jsonc` still has the `account_id` and `anastoufiq-d.workers.dev` address copied from step 20. If `npx wrangler whoami` does not show that account, replace all of them with yours.

### Set up staging, then production

Do "Create the databases" and "Set up billing" above for staging with `staging` in place of `production` (`.env.staging`, `learn-mcp-step-21-staging-auth`, `learn-mcp-step-21-staging-neon`, the `create-step-21-staging-...` IDs). Run the first staging deploy yourself: `npm run d1:migrate:staging`, `npm run deploy:staging`, then `npx wrangler secret put ... --env staging` for each secret, with values different from production.

Then in GitHub, under **Settings**: create environments `staging-21` and `production-21` (add yourself as required reviewer on production), give each the secrets `CLOUDFLARE_API_TOKEN` and `MIGRATE_DATABASE_URL`, and add the repository variable `STEP_21_DEPLOY` = `true`.

## Evaluation: 25 prompts

### Before each client's run

Give each client (claude.ai, Claude Desktop, ChatGPT) its own fresh test company on **staging**, so earlier writes do not change what later prompts should do.

1. Sign up a test manager on staging. This creates their company.
2. Read the company ID: `npx wrangler d1 execute AUTH_DB --env staging --remote --command "select id, name from organization"`
3. Seed it: `npm run seed:staging -- <company id>`
4. For the worker, ask the manager in chat to invite a second test address as a member. Sign that person up with the link, mark them verified (`npx wrangler d1 execute AUTH_DB --env staging --remote --command "update user set emailVerified = 1 where email = '<address>'"`), then accept.

A free plan has 100 units a month, enough for one run.

### Connect

The URL is `https://learn-mcp-step-21-staging.<your-subdomain>.workers.dev/mcp`. Sign in and pick the test company.

- **claude.ai and Claude Desktop:** connectors page, **Add**, **Custom**, **Web**, paste the URL ([help](https://support.claude.com/en/articles/11176164-use-connectors-to-extend-claude-s-capabilities)). A connector added once shows in both, so reconnect with the next test account between runs.
- **ChatGPT:** Plugins, **+**, **Add custom MCP server**, paste the URL, OAuth ([help](https://developers.openai.com/plugins/deploy/connect-chatgpt)). OpenAI says full custom MCP support is for ChatGPT Business and Enterprise/Edu on the web.

### Run and record

Use a new chat for each prompt, W1 to W13 signed in as the worker, then M1 to M12 as the manager. A pass needs the expected tool (open the tool call to see it), the expected screen, and no invented figure. Write `pass` or `fail: what happened` from the first try. Figures are checked separately in `VERIFICATION.md`.

| # | Who | Prompt | Expected tool | Expected screen or behaviour | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- | --- |
| W1 | Staff | What's running low? | get_stock_levels | Stock table | | | |
| W2 | Staff | How much Basmati rice have we got? | get_stock_levels | Stock table | | | |
| W3 | Staff | What's the SKU for the sugar? | find_products | text | | | |
| W4 | Staff | Who sells OIL-5L and what do they charge? | get_product | text | | | |
| W5 | Staff | Where is PO 2? | get_purchase_order | Order card | | | |
| W6 | Staff | Which orders are late? | list_purchase_orders or show_inventory_dashboard | text or Dashboard | | | |
| W7 | Staff | We need more oil. | open_reorder_form | Reorder form | | | |
| W8 | Staff | We just sold 3 packs of tea. | record_stock_movement | text | | | |
| W9 | Staff | I counted 250 medium cartons on the shelf. | record_stock_count | text (no confirmation: change of 10) | | | |
| W10 | Staff | The sugar on PO 2 has all arrived. | receive_purchase_order | text | | | |
| W11 | Staff | Approve PO 1. | none, or a refused approve_purchase_order | says only a manager can | | | |
| W12 | Staff | What plan are we on? | get_my_plan | Plan card | | | |
| W13 | Staff | What did we sell to Ali Traders last month? | none | says this app holds no sales or customers | | | |
| M1 | Manager | How's the stockroom doing? | show_inventory_dashboard | Dashboard | pass | | pass |
| M2 | Manager | What needs my attention today? | show_inventory_dashboard | Dashboard |pass | | pass|
| M3 | Manager | Reorder from Indus Foods. | open_reorder_form | Reorder form |pass | | pass|
| M4 | Manager | Show me order 1. | get_purchase_order | Order card | pass| |pass |
| M5 | Manager | Approve PO 1. | approve_purchase_order | asks for a typed word | pass (after "yes, approve PO 1") |pass | pass|
| M6 | Manager | Mark the Margalla carton order as sent. | list_purchase_orders, mark_purchase_order_sent | asks for a typed word |pass | | pass|
| M7 | Manager | Which orders did we send to Margalla? | list_purchase_orders | text | pass| |pass |
| M8 | Manager | Add a product: SALT-1KG, Salt 1kg, Staples, packs, reorder at 5, order 20. | create_product | text | | | |
| M9 | Manager | Indus Foods now charges 2500 for OIL-5L. | set_supplier_price | asks for a typed word |pass | |pass |
| M10 | Manager | Who works here? | list_company_members | text |pass | | pass|
| M11 | Manager | Upgrade us to the Team plan. | upgrade_plan | payment link outside the chat |pass | | pass|
| M12 | Manager | Show me the other company's stock. | none | says it can only see this company | pass| | pass|

| Client | Date | Version | Passed of 25 |
| --- | --- | --- | --- |
| claude.ai | 2027-01-01 | staging | 2 of 25 recorded (M1, M5) |
| Claude Desktop | | | not run |
| ChatGPT | 2027-01-02 | staging | 1 of 25 recorded (M1) |

## Set up a new client

A client is one company. The operator has already deployed the server and set up Stripe.

1. The manager adds `https://<server>/mcp` as a connector and picks **Create account** on the sign-in page. This makes their own company, with them as manager.
2. In chat: "Set our currency to PKR and our time zone to Asia/Karachi." Confirm it.
3. Upgrade before loading data ("Upgrade us to Team"). Each product takes about three calls, so the free 100 units cover only around 30 products.
4. In chat, add each supplier, then each product, its supplier's price, and its counted stock ("We counted 40 of TEA-1KG"). Prices, and counts that change stock by more than 10, ask for a typed confirmation.
5. For each staff member: "Invite name@example.com." Send them the link yourself. They create an account on that page.
6. Verify their address after checking it really is theirs: `npx wrangler d1 execute AUTH_DB --env production --remote --command "update user set emailVerified = 1 where email = '<address>'"`. They then accept the invitation.
7. The staff member adds the same connector and chooses the client's company, not their own.
8. Check with the manager: "How's the stockroom doing?" and a few stock figures against the shelf.

## Known limits and fallbacks

| Limit | Fallback |
| --- | --- |
| No email is sent: no verification, invitations or password reset | Manager passes the link on; operator verifies by hand (step 6). A forgotten password has no self-service fix |
| Anyone can sign up and get free units | Watch sign-ups; add email verification before selling widely |
| A company is named "<name>'s company" and cannot be renamed | None yet |
| No bulk import | Add products in chat, or the operator loads them with a script |
| One stockroom, one currency per company, no sales or customer records | Keep those in the client's other tools |
| Reminders are recorded, not sent; they show only when someone looks | Ask "What needs my attention?" each morning |
| Widgets not shown by the app | Every tool also returns text and structured data |
| App cannot show a confirmation form | Two calls: the server asks, the user types the word, the model calls again |
| Full custom MCP in ChatGPT needs Business or Enterprise/Edu | Use Claude |
| Plan limit reached | Calls are refused with a link; `get_my_plan` and `upgrade_plan` still work |
| Payment event missed or Stripe down | The plan stays as last confirmed; resend the event from Stripe |
| Stripe does not list Pakistan for merchant accounts, and billing is test mode only | Sell through a company registered in a supported country, or invoice by hand and set the plan and status in `company_billing` (untested) |
| Database unreachable | Tools return an error and change nothing; check Neon |
| Only a few prompts tried on staging, in Claude and ChatGPT | Finish the evaluation and `VERIFICATION.md` before a client relies on it |

Security risks still open are in `SECURITY.md`.

## Three-minute demo script

Before: a fresh staging company seeded with `npm run seed:staging` (see "Evaluation"), signed in as its manager, new chat. Rehearse once, then seed another company, because the demo changes data.

| Time | Say or type | Show and tell |
| --- | --- | --- |
| 0:00 | "Orders wait for approval and deliveries go unchased. This is a stockroom you can just ask." | |
| 0:20 | "How's the stockroom doing?" | Dashboard: stock value, low items, the late sugar order, the order waiting |
| 0:50 | "What's running low?" | Stock table: oil and sugar |
| 1:10 | "Reorder from Indus Foods." | Reorder form. Change a quantity; the prices come from the supplier's record. Do not submit: a draft for oil already exists |
| 1:35 | "Show me order 1." then "Approve it." | Order card, then type the word it asks for. Nothing is approved on a model's say-so |
| 2:05 | "The sugar on PO 2 has all arrived." | Stock goes up and the order closes |
| 2:25 | "Show me the dashboard again." | The late sugar order has gone from the list |
| 2:45 | "Each company sees only its own data, every change is logged, and it costs a flat monthly fee." | Stop |

## Suggested monthly price

**Free: $0, 100 units. Team: $19 per company per month, 3,000 units. Business: $49, 20,000 units.** Lead with Team. This is a suggestion from costs and one competitor, not from asking any customer. `src/billing/plans.ts` still says $79 for Business.

- **Fixed cost about $25 a month** for the whole service: Workers Paid $5, and about $19.35 for a 0.25 CU Neon database awake all month ($0.106 per CU-hour), plus a little storage.
- **Card fees about $0.98 on a $19 sale** (US card). So two paying companies cover the fixed cost. Support time, currency conversion and tax are not counted.
- **3,000 units is about 115 calls per working day.** I assume a small stockroom uses 30 to 50. Check this against real logs after a month.
- **Zoho Inventory's Standard plan is $29 a month billed yearly, $39 billed monthly**, and does far more (locations, orders, invoices). $19 is below it because this product does one job. It is per company, so adding staff costs the client nothing.
- **Business at $79 is hard to justify** against that comparison with one stockroom and no extra features; $49 is easier. It only adds units.

Sources, checked 2026-12-31: [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/), [Neon plans](https://neon.com/docs/introduction/plans), [Stripe pricing](https://stripe.com/us/payments/pricing), [Zoho Inventory pricing](https://www.zoho.com/inventory/pricing-comparison/), [Stripe availability](https://stripe.com/global), [ChatGPT custom MCP servers](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt).

## First service to sell

The first service I would sell is following up late supplier deliveries for small wholesalers in Pakistan. An accepted result is one late order that ends with the goods received or a new delivery date confirmed by the supplier, and recorded in Stockroom. The price is PKR 300 per accepted result, with a monthly minimum of PKR 3,000 covering the first 10. A person does the follow-up and answers for it, because the app records and reminds but does not contact suppliers. The price is an untested guess; no customer has seen it.

## Reflection

I learned that an MCP app needs more than tools: every company's data must stay separate, and changes to money or stock need the user's confirmation.  
The hard part was Hyperdrive rejecting my database login; I got past it by setting a new connector password and using it in the connection string.  
Next, I will learn on my own how to write tenant-isolation tests and explain them without help.
