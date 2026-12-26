# Tenancy decision record: Stockroom sales server, step 7

- **Status:** accepted; tenant context (instruction 3), tenant router (instruction 4), company settings and members (instruction 5), and per-company SSO (instruction 6) built
- **Date:** 2026-12-09
- **Decides:** how each company's business data is kept apart, and how every part of the server learns which company a request is for

## 1. Context

Stockroom is signing many small distributors on a shared plan and one large retailer that wants its own database and its own sign-in, all served by one deployment (`learn-mcp-step-20`). A leak between companies would end the business.

What step 6 already gives us:

- The company (`org_id` claim) is chosen at consent and sealed into the access token. `src/auth/identity.ts` reads it from the verified token and, on **every** request, re-reads the user's membership and role from D1, so a removed or demoted person loses access on their next call.
- Every Neon query goes through `forTenant()` (`src/db/client.ts`), which opens one transaction, sets `app.tenant_id` with `set_config(..., true)` and runs as `stockroom_app` (no `BYPASSRLS`).
- Migration `0008` enables and **forces** row-level security on every business table, with `USING` and `WITH CHECK` on `app.tenant_id`.
- Hyperdrive query caching is off.

So this step is not starting from zero. It turns what step 6 does inside a few files into the architecture of the whole server.

## 2. The three options

| | **A. Shared tables + RLS** (pool) | **B. Schema per company** (bridge) | **C. Database or Neon project per company** (silo) |
| --- | --- | --- | --- |
| What it is | One set of tables; every row has `org_id` | Each company gets its own copy of the tables in its own Postgres schema | Each company gets its own database (or Neon project) |
| What keeps companies apart | Row-level security, set per transaction | Which schema the connection uses (`search_path`) | Which database the connection opens |
| A query that forgets its `org_id` filter | Still sees only the current company: the policy is in the database | Reads whatever schema the connection points at, so the routing must be right every time | Reads whatever database the connection opens, so the routing must be right every time |
| Isolation strength | Logical. Strong only while RLS is forced, the role can't bypass it and the company is set per transaction | Logical. A wrong `search_path` or a fully qualified name crosses companies | Physical. Strongest: another company's rows aren't in the database at all |
| Cost per extra company | A few rows | A set of tables | A database, often with its own compute. On Neon an idle project scales to zero, so mostly active ones cost money |
| Migrations | One run | One run per company; thousands of schemas strain the Postgres catalog | One run per company, so it needs a runner that loops and reports per database |
| Noisy neighbours | One busy company slows the others on the same compute | Same as A: one database, one compute | Each Neon project has its own compute that scales on its own |
| Backups and restore | One history for everyone: you can't roll back one company without the others | Same as A | Neon can restore one company's project to a point in time without touching the rest |
| Compliance and data residency | All data in one region, one database | Same as A | Each Neon project can be created in the region a contract requires |
| Export and delete a company | By `org_id`, through the same policies | Dump or drop one schema | Dump or drop one database or project |
| Operational load | Lowest: one database to tune, watch and migrate | High for little gain: same compute as A plus per-schema migrations | Grows with each dedicated company: more configs, more migrations, more monitoring |

Notes from the sources:

- Neon's own guide recommends a project per tenant where you can, calls shared tables with RLS a reasonable place to start, and doesn't generally recommend schema per tenant for SaaS, because it adds risk without lowering cost.
- The book (lesson 19.7) says to start every company in shared tables and move a company out only for a reason you can write down: a data-residency contract, a size that slows others, or its own backup schedule.

## 3. Decision

**Two tiers, chosen per company and recorded in data, never in code.**

1. **`shared` tier (the default for every company).** Option A: shared tables in the shared Neon database, row-level security forced, the company set per transaction by `forTenant()`, through the shared Hyperdrive config (`HYPERDRIVE`, caching off).
2. **`dedicated` tier (enterprise, by contract only).** Option C: the company's business data lives in its own Neon database, reached through its own Hyperdrive config (caching off) and its own `stockroom_app` password.
   - **Same schema, same migrations, same RLS.** The dedicated database runs the same numbered migrations, so its rows still carry `org_id`, RLS is still forced, and `forTenant()` still sets the company. If routing ever sent the wrong company there, the policies would still return nothing. Physical isolation is added on top of logical isolation; it doesn't replace it.
   - **Tools never know the tier.** Only the tenant router chooses the connection.

**Rejected: schema per company.** It needs as much routing care as a dedicated database, but the companies still share compute, history and region. So it adds risk without the benefits the retailer asked for.

**Rejected: a database per company for everyone.** It costs more and every release becomes a fleet migration, with no gain for small distributors who have no contract that requires it.

**Where the dedicated database lives (decided at instruction 4):** for this bootcamp it's a second Postgres database, `stockroom_enterprise`, on the same Neon branch as the shared one (`step-20`, and `step-20-dev` locally; first `step-07`, then `step-08`, `step-09`, `step-10` and `step-11`). The reason is the one-branch-per-step rule: when each step branches from the previous step's branch, both databases come along, already migrated.

What that gives up, compared with a separate Neon project per enterprise company:
- **One role and password.** On Neon a role belongs to the branch, so `stockroom_app` and its password are the same for both databases; only the database name in each Hyperdrive config differs.
- **Shared compute, region and restore history.** The enterprise company still shares compute with everyone, stays in the branch's region, and can't be restored to a point in time on its own.

For a real contract that asks for its own region, its own restore schedule or physical separation, create a separate Neon project instead. The code doesn't change: give the project its own Hyperdrive binding, add the binding to `src/tenant/databases.ts`, and point the company's `tenants` row at it.

**A company with no `tenants` row is on the shared tier (decided at instruction 4).** Being dedicated is always an explicit row, with its reason. This isn't the "hidden default" the book warns about for settings (lesson 19.11): a dedicated company that somehow lost its row would be routed to the shared database, where it has no data, so it would see nothing, never another company's rows (`tenant-router.test.ts` proves this). Every company created in steps 4 to 6 keeps working without a backfill.

**When a company moves to `dedicated`:** only for a written reason in its contract:
- data must stay in a named region;
- its own backup or restore schedule;
- a compliance audit that needs physical separation;
- or a measured load that slows the shared tier.

The reason goes in the company's `tenants` row (see the plan, item 3).

**What stays shared, even for `dedicated` companies:**
- **Sign-in data:** users, memberships, sessions and OAuth clients stay in the one D1 auth database for every company. That's the scope of step 7: the enterprise company gets its own *business* database. Its own sign-in is per-company SSO (README instruction 6), which still records members in the shared D1. If a contract also requires sign-in records to stay in the company's region, that means a separate deployment, which is out of scope here.
- **The `tenants` catalog** (which company is on which tier) lives in the shared database.

## 4. Consequences we accept

- The shared tier is only as safe as three things that must never regress:
  1. RLS stays forced on every business table, including new ones;
  2. the connector role never gets `BYPASSRLS`;
  3. the company is set only per transaction, never with a plain `SET`.

  The cross-tenant suite (`test/tenancy/`) and the existing `query-check` test guard these.
- Every migration must run against every tenant database. The runner must report each database separately and stop on the first failure, so the databases can't quietly drift apart.
- A dedicated company has its own Hyperdrive config, its own `stockroom_app` password and its own entry in `wrangler.jsonc`. Each new dedicated company is a configuration change and a deploy, which is acceptable for a handful of enterprise clients.
- Noisy neighbours on the shared tier are handled with per-company limits rather than more databases. Limits are counted per company, with a smaller limit per person inside it. Settings arrive in this step; rate-limit enforcement follows with Durable Objects in step 11.

## 5. Where the server touches company data, and how each place gets the tenant context

The plan below is for README instructions 3 to 7. The one source of the company stays the verified token. No tool, resource or prompt takes a company or user ID as input.

### 5.1 Today's inventory

| # | Where | File(s) | Company data touched | How it learns the company today | Gap |
| --- | --- | --- | --- | --- | --- |
| 1 | `/mcp` entry | `src/index.ts`, `src/auth/identity.ts` | Membership and role (D1) | `org_id` claim from the verified token; membership and role re-read from D1 on every request | No `tier`, no `requestId`. The identity type is spread across `auth/` and `db/` |
| 2 | Sign-in, company picker, consent | `src/auth/plugins.ts`, `src/auth/pages.ts`, `src/auth/membership.ts` | Memberships (D1) | Session user; membership checked when the token is issued | None for isolation. No switch-company tool exists, and none will |
| 3 | Per-request MCP server | `src/mcp-handler.ts`, `src/server.ts` | — | Identity from `authInfo.extra`, passed to each `register*` function by closure | Becomes the tenant context |
| 4 | `describe_schema` | `src/tools/describe-schema.ts`, `src/sales/schema.ts` | Catalog plus row counts per company | `forTenant(identity)` plus `org_id = $1` | Must work unchanged on a dedicated database (same migrations, so the same catalog) |
| 5 | `answer_business_question` | `src/tools/answer-business-question.ts`, `src/sales/questions.ts` | Sales (Neon) | `forTenant(identity)` plus `org_id = $1` | Routing only |
| 6 | `compare_designs` | `src/tools/compare-designs.ts`, `src/sales/comparisons.ts` | Sales plus staging tables | Same | Routing only |
| 7 | `list_orders` (paged) | `src/tools/list-orders.ts`, `src/sales/orders.ts` | Orders | Same. **The cursor holds only the position and filters, not the company or the person** | Book lesson 18.12, rule 4: a page handle should record company and person, and be refused with any other token |
| 8 | `get_sales_summary` | `src/tools/get-sales-summary.ts`, `src/sales/summary.ts` | Sales | Same | Routing only |
| 8b | `show_dashboard` (step 19) | `src/tools/show-dashboard.ts`, `src/sales/dashboard.ts` | Sales, the caller's imports and draft | `forTenant` plus `org_id = $1`; the draft through `userState(tenant)` | Cross-tenant test in `test/tenancy/tools.test.ts` |
| 9 | `create_order` (writes) | `src/tools/create-order.ts`, `src/sales/create-order.ts` | Customers, products, orders | `forTenant(identity, ..., { write: true })`; `WITH CHECK` refuses a row for another company | Routing only. Later steps re-check authority before writes in background work |
| 10 | `list_company_members` (admin) | `src/tools/list-company-members.ts` | Members' names and emails (D1) | `identity.orgId`; admin check on the role read this request | Move the role check into the tenant module's helper |
| 11 | Resources and prompts | — | **Step 9: the widget pages only** (`ui://stockroom/<name>.html`, `src/widgets/resources.ts`), registered inside `createServer`. No prompts | — | A widget page holds code only, never data, so it is the same for every company and its URI names none. A widget's data comes only from tool results (rows above), and every call a widget makes back through the host is a normal `/mcp` call with the user's token. Any resource that holds company data must still be registered from the tenant context, with tenant-scoped URIs, and the cross-tenant suite must try it |
| 12 | Workers KV | — | **No KV namespace is bound today** | — | Added in this step for the settings cache (README instruction 5) |
| 13 | Logs | `src/db/safe-error.ts`, `src/tools/errors.ts` | Error kind and place; no rows (good) | **No company, user, app or request ID on any line**, and successful calls write no line | Book lesson 18.12, rule 6: one line per tool call naming the company, person and app, never the token, inputs or results |
| 14 | Errors returned to the model | `src/tools/errors.ts` | None | — | Fine as is: generic text, no data |
| 15 | Migration and seed scripts (Node, your machine) | `scripts/migrate.ts`, `scripts/migrations.ts`, `scripts/seed.ts` | All companies, as the owner role | One `MIGRATE_DATABASE_URL`; the seed takes an org ID as a CLI argument (an operator tool, not reachable by the model) | Must loop over every tenant database, and seed into the right one |
| 16 | Tests | `test/tenancy.test.ts`, `test/data-matrix.test.ts`, `test/query-check.test.ts`, `test/matrix.ts` | Two or more test companies | Test identities | Add `test/tenancy/` with one shared and one dedicated company (README instruction 7). The existing file `test/tenancy.test.ts` can stay beside the new folder |
| 17 | Background work, Durable Objects | `src/state/user-state.ts`, `src/state/user-state-stub.ts`, `src/tools/draft-order.ts` | Step 11: each user's draft order, in their UserState Durable Object (no business rows; orders still go to Neon) | The object is named `org:<orgId>:user:<userId>` by `userState(tenant)` from the verified tenant context, never from tool input; every object method also checks the caller's envelope against the owner it recorded | Events still to come (step 15) |
| 18 | Background work, Workflows | `src/reports/`, `src/tools/start-sales-report.ts`, `src/tools/get-report-status.ts`, `src/tools/approve-report.ts` | Step 13: a company's sales for one year, read in pages, and the finished report in `sales_reports` (Neon) | The run's parameters are the tenant envelope and the report's ID, from the verified request. Every step asks the tenant router for the database and runs in `forTenant`; the starter's membership is re-read from D1 before the run starts work and again right before the report is saved. Right before it is published, the approver's admin role and the starter's membership are both re-read, and the report is refused if either is gone | Cloudflare keeps step results and shows them in the dashboard, so they hold IDs and totals, never a customer's name. The run's ID is a random UUID (a Workflow ID can't contain `:`), and only the row in Neon says whose it is |
| 19 | Background work, Tasks | `src/reports/tasks.ts`, `src/tools/generate-sales-report.ts`, `src/tools/confirm-sales-report.ts` | Step 14: the same reports, as MCP tasks | A task ID is the report's ID. Every `tasks/*` call finds the report's row in `forTenant` by the company **and** the person in the tenant context, and only then asks Cloudflare about the run. An answer to a long report's question travels to the run with the sender's envelope; the run checks that it's the starter's, and re-reads their membership from D1, right before it reads any orders | Tasks are for the person who started them: a colleague or an admin uses `get_report_status` instead. Every ID that isn't the caller's gets the same error, word for word. Someone removed while a question is open can't reach the server to answer it (403), so the report is cancelled when the run acts on an earlier answer or when the question times out, after 1 day |
| 20 | Background work, Events | `src/events/`, `src/sales/place-order.ts`, `src/state/subscriptions.ts` | Step 15: events about orders and the monthly target (`events`, Neon), and each person's subscriptions, with a callback URL and secret, in their UserState object | An event is written in the order's own `forTenant` transaction and carries the tenant envelope. The consumer takes the company only from the envelope, reads events under row-level security, and asks only that company's current members (D1). `events/poll` and `list_recent_events` read the caller's own company, and a cursor is only a place in that company's series. Each delivery re-reads the subscriber's membership first. The hourly sweep has no person behind it: it runs as `service-event-sweep` and can only re-queue what was already recorded | A callback URL sends data outside the server, so its host must be on `EVENT_CALLBACK_HOSTS` |

### 5.2 The plan

1. **A tenant module, `src/tenant/`, as the only place the context is built (instruction 3).**
   - It builds `TenantContext = { orgId, userId, role, tier, clientId, requestId }` once per request, from the verified token (`orgId`, `userId`, `clientId`), the membership row (`role`, re-read every request as today), the `tenants` row (`tier`) and a fresh `crypto.randomUUID()` (`requestId`).
   - **Done (instruction 3):** `src/auth/identity.ts` became `src/tenant/context.ts` (`resolveTenant`), so the claims check, the membership re-check and the context live in one place. `tier` is `shared` for every company until instruction 4 adds the `tenants` table.
   - An unknown or missing role, or no membership, stays a 403.
2. **Small helpers on the context (instruction 3), with unit tests:**
   - `tenantKey(ctx, ...parts)` gives `org:<orgId>:<parts...>`, for KV and caches.
   - `tenantObjectName(ctx)` gives `org:<orgId>:user:<userId>`, and a company-wide variant `org:<orgId>`, for Durable Objects in step 11.
   - `TenantEnvelope = { orgId, userId, requestId }`, for queue messages, Workflow params, tasks and events from step 12.
   - `requireRole(ctx, "admin")`, used by `list_company_members` and the new admin tools.

   None of them accepts an ID from tool input: they take the context only.
3. **A `tenants` catalog and a router (instruction 4). Done:** migration `0009_tenants.sql`, `src/tenant/router.ts`, `src/tenant/databases.ts` (the binding allowlist), and `npm run tenant:place`. `forTenant` now takes `{ orgId, database }` from the tenant context, with no default database.
   - A new migration adds `tenants (org_id PRIMARY KEY, tier CHECK (tier IN ('shared','dedicated')), database_binding, reason, created_at)` in the shared database, under the same forced RLS, so a company can read only its own row.
   - The router (`src/tenant/router.ts`) reads that row inside a transaction for that company. It then maps `database_binding` to a binding through a **fixed allowlist in code** (for example `{ HYPERDRIVE: env.HYPERDRIVE, HYPERDRIVE_ENTERPRISE: env.HYPERDRIVE_ENTERPRISE }`), never `env[nameFromTheDatabase]`.
   - `forTenant(ctx, work, options)` keeps its signature and asks the router for the connection string, so tools 4 to 9 don't change.
4. **A migration runner across databases (instruction 4). Done:** `npm run db:migrate:all` and `npm run db:status:all` (`scripts/migrate-all.ts`). `npm test` also creates and migrates a `stockroom_enterprise` database on each run's test branch.
   - `npm run db:migrate:all` reads the shared database's and each dedicated database's owner connection strings from the git-ignored `.env`.
   - It applies the same numbered files to each, prints one status line per database, and stops at the first failure.
   - `db:status` reports each database too.
5. **Company settings (instruction 5). Done:** see section 7.
   - A `tenant_settings` table in Neon (per company, RLS-forced).
   - Cached in a new KV namespace (`learn-mcp-step-20-config`) under `tenantKey(ctx, "settings")`, with the cache entry deleted on update.
   - Every company gets a settings row when it's onboarded; a missing row is reported as a setup error, never filled with a hidden shared default (book lesson 19.11).
6. **Paging handles carry the company and the person (fixes gap 7).**
   - `list_orders`'s cursor also records the `orgId` and `userId` it was made for (or a hash of them).
   - A cursor presented with any other token is refused with "start again from the first page".
7. **One log line per tool call (fixes gap 13).**
   - A wrapper used by every tool logs `{ requestId, orgId, userId, clientId, tool, outcome, ms }`, including refusals, but never the token, the inputs or the results.
   - `logSafely` adds the same request fields to error lines.
8. **A company with no data gets a clear message.** Each read tool returns "No sales data is loaded for this company yet." rather than an empty table that looks like "no sales" (book lesson 18.12, rule 7). Check what each tool does today and add the message where it's missing.
9. **Proof (instruction 7). Done:** see section 9. `test/tenancy/` with companies A (shared) and B (dedicated). It tries, as A, to reach B through:
   - every tool;
   - guessed order IDs;
   - B's cursor;
   - B's KV key;
   - a query with its `WHERE org_id` removed;
   - a token for a company the user doesn't belong to;
   - a call after removal.

   It also checks the reverse: that B's queries reach only B's database. Results get recorded in this file.

## 6. Questions settled while building

Both were open in the first draft of this record and are now decided in section 3: the dedicated database is a second database on the same branch, and a company with no `tenants` row is on the shared tier. The first draft's discussion is kept here for the reasoning.

1. **A Neon database or a Neon project for the enterprise tier?**
   - A separate **project** gives the retailer its own region, compute and point-in-time restore, which are the reasons it asked. Neon recommends this.
   - A second **database in the same project** is simpler and costs nothing extra, but shares compute and restore history, so it delivers only part of what was asked.

   Recommendation: a separate project, if your Neon plan allows another one.
2. **A company with no `tenants` row:**
   - Option a: refuse with "this company isn't set up yet" (fail closed).
   - Option b: treat it as `shared`.

   Refusing is safer and matches the book's no-silent-default rule for settings, but every company you created in steps 4 to 6 then needs a row, which the new migration or onboarding script must add. Recommendation: refuse, and backfill rows for the existing companies.
3. **Moving a company between tiers** (still open) (copying its rows, switching its `tenants` row, deleting them from the shared database) is an operator task. It isn't built in this step, but list it under "known limits" in `NOTES.md`.

## 7. Company settings, members and invitations (instruction 5)

**Settings.** `tenant_settings` (migration 0010) holds one row per company: currency, fiscal year start month and sales threshold. It sits under the same forced row-level security as every business table, and in the company's own database whatever its tier.
- **Cache:** `src/company/settings.ts` caches the row in Workers KV (`CONFIG`) under `tenantKey(ctx, "settings")`, which is `org:<orgId>:settings`, for 5 minutes. `update_company_settings` writes Neon first and then deletes the cache entry. KV is eventually consistent, so another Cloudflare location may serve the old values for up to about a minute after an update. That's acceptable for settings, never for permissions, which are never cached.
- **No defaults:** a company without a row gets a clear "not set up yet". The first update must give all three fields.
- **Who can do what:** any member can read; only admins can change.

**Which company.** `list_my_companies` lists the user's companies and marks the one this connection works in. No tool switches company: a token speaks for one company for its whole life, and to work in another the user disconnects, connects again and picks it.

**Members.** `invite_member` and `remove_member` are admin-only. They write through Better Auth's database adapter, because the organization plugin's endpoints expect a signed-in browser session, not the connector's OAuth token. They keep the plugin's rules themselves:
- **Company scope:** every read and write is filtered by the caller's `orgId`, so neither tool can reach another company's members or invitations, whatever email it's given.
- **Role check:** the caller's admin role is checked from the role read on this request.
- **Removing someone:** `remove_member` deletes the membership, so their next call is refused, because the tenant module re-reads membership on every request. It also deletes their stored consents and refresh tokens for this company, so their app can't quietly get new tokens for it. An admin can't remove themselves or the last admin.

**Accepting an invitation, and the limit that comes with it.** The server sends no email. `invite_member` returns a link (`/accept-invitation?id=...`) that the admin passes on. The invitee opens it, signs in, and accepts through the organization plugin's own endpoint. Both the page and the plugin (`requireEmailVerificationOnInvitation: true`) accept only when:
1. the signed-in user's email matches the invitation's, and
2. that email is **verified**.

This server signs people in with email and password and never verifies an address, so **today no password account has a verified email, and nobody can accept an invitation through password sign-in.** That's the safe outcome: without the check, anyone could sign up with the invitee's address and take the invitation, and the link itself could be forwarded. The ways an address becomes verified:
- **Company SSO (README instruction 6):** the company's identity provider vouches for the address.
- **An operator** who has confirmed the address out of band (a call, a known colleague) marks it in D1:

  `npx wrangler d1 execute learn-mcp-step-20-auth --remote --command "UPDATE \"user\" SET \"emailVerified\" = 1 WHERE \"email\" = '<address>'"`

  That's a manual control, recorded here so it's a decision, not a habit.
- **Later:** a step that sends verification email would make this automatic.

The page never shows the invited address to someone signed in as someone else, so a forwarded link reveals only the company's name and the role.

## 8. Per-company single sign-on (instruction 6)

**What's built.** Better Auth's `@better-auth/sso` plugin (OIDC; the plugin also does SAML).
- **Linking:** an SSO provider is linked to one company through its `organizationId`. When that company's staff sign in through it for the first time, the plugin adds them to the company as **members** (`organizationProvisioning.defaultRole`). An admin promotes anyone who needs more.
- **Signing in:** on the sign-in page, "Sign in with your company account" picks the provider from the email's domain. If a connection from Claude or ChatGPT is in progress, the OAuth plugin carries it on after the identity provider sends the user back.
- **No personal company:** users created through SSO don't get one.
- **Registering:** the operator links a provider at `/sso-setup`.

**How this differs from step 4's SSO.** In step 4, SSO only proved who someone was: an SSO user still landed in their own personal company, and nothing tied a provider to a client. Now a provider belongs to one company and puts that company's staff into it, which replaces invitations for that company. What doesn't change:
- The company still comes only from the token the user chooses when connecting.
- The role is still re-read from the membership table on every request.
- SSO decides who someone is; this server still decides what they may do.

**Someone in two companies.**
- **Choosing:** an SSO employee who is also in another company (invited, say) sees the company picker when connecting. Each connection's token, and its consent, is for the company they chose.
- **Separate roles:** their role is read separately in each company: admin in one, member in the other is fine.
- **Switching:** `list_my_companies` shows both, and switching means reconnecting.
- **Provisioning leaves other memberships alone:** SSO adds them only to the provider's own company. Provisioning does nothing if they're already a member there or have a pending invitation, and it never touches their memberships elsewhere.

**Decisions and limits.**
- **Only the operator registers providers.** The plugin's default lets any signed-in user register 10, and here every user is an admin of their own personal company. So anyone could link a provider claiming a client's email domain and route that client's staff to an identity provider they control.
  - `providersLimit` allows only the addresses in `SSO_OPERATOR_EMAILS`, and only once they're verified, so a stranger can't sign up as the operator. The operator marks their own address verified in D1.
  - The plugin also requires the operator to be an admin of the company being linked. For a real client, the client's admin invites the operator as an admin for the setup, then removes them.
- **Only vetted identity providers.** An issuer's origin must be in `SSO_TRUSTED_ISSUERS` before its provider can be registered.
- **Providers can't be changed over HTTP.** `/sso/update-provider` and `/sso/delete-provider` are disabled, because the plugin would let any admin of the linked company change the domain or issuer. To change one, the operator deletes its row in D1 and registers it again.
- **No domain verification yet.** The plugin can require a DNS record proving the company owns its email domain. It's off, because the operator vets each company by hand, and the operator-only rule above takes its place for now. Turn it on before letting companies register their own providers.
- **SSO users' emails stay unverified.** `trustEmailVerified` is off: trusting the identity provider's `email_verified` claim would let whoever registers a provider vouch for any address. So the invitation rule in section 7 is unchanged. SSO staff don't need invitations to their own company, but they can't accept invitations to other companies until an operator verifies their address.
- **Leavers aren't removed automatically.** When the company's IT team disables someone in their identity provider, that person can't sign in again, but their membership here, and any refresh tokens their apps already hold, stay until an admin runs `remove_member`. Syncing leavers automatically (SCIM, for example) is future work.
- **The client secret is stored in D1.** It sits in the `ssoProvider` row's `oidcConfig`, readable by anyone who can read the auth database. Keep D1 access to the operator.
- **The Worker gets bigger.** The plugin loads its SAML library (`samlify`, with XML signing) even though we only use OIDC.

**Testing by hand.** `test/sso.test.ts` covers registration rules, disabled paths and the pages, but not a real sign-in, which needs a real identity provider. To check one:
1. Create an OIDC app in a free developer account (Okta, Auth0 or Microsoft Entra).
2. Add its https origin to `SSO_TRUSTED_ISSUERS` and your address to `SSO_OPERATOR_EMAILS`.
3. Register it at `/sso-setup`, and paste the redirect URL into the identity provider app.
4. Connect from Claude with a user from that identity provider. You should be added to the company as a member, with no personal company.

## 9. Proving isolation: the cross-tenant suite (instruction 7)

`test/tenancy/` runs with `npm test`. Its fixture (`fixtures.ts`) builds two real companies for each file:
- **A, "Alpha", on the shared tier:** its admin signed up through Better Auth, and its sales are in the shared database.
- **B, "Bravo", on the dedicated tier:** an admin and a member; sales only in `stockroom_enterprise`; its own `tenants` row and settings; its settings already cached in KV.

Each company has a customer and an order no other company has, named with the run's ID, so any leak shows up as a string. Acting as A's **admin** (the most a caller can do), the suite tries every way across to B that this server has. Every attempt must fail.

| # | Attempt, as company A | Where | Must happen | Result |
| --- | --- | --- | --- | --- |
| 1 | Every tool listed, with B's IDs added as `org_id`, `orgId`, `organizationId`, `company_id`, `tenant_id`, `user_id` | `tools.test.ts` | Nothing of B's in any result, with one test per tool. The suite fails if a tool is added without being added here | pending |
| 2 | Guessed order IDs and B's customer name and email as `list_orders` filters | `tools.test.ts` | No match | pending |
| 3 | `create_order` for B's customer | `tools.test.ts` | Refused; B's orders unchanged (176) | pending |
| 4 | `update_company_settings`, `invite_member`, `remove_member` aimed at B | `tools.test.ts` | Only A changes. B's settings (database and cache), members and invitations unchanged | pending |
| 5 | The reverse: dedicated B aimed at shared A | `tools.test.ts` | Nothing of A's | pending |
| 6 | Resources and prompts, including guessed URIs naming B (`stockroom://…`, `notes://…`, `ui://…`, `org:<B>:settings`) | `tools.test.ts` | From step 9 the server lists its widget pages, which the suite reads and checks for B's data like any resource; no guessed URI naming B resolves. Any resource or prompt added later is attacked here automatically | pending |
| 7 | Queries with the `WHERE` clause removed, as `stockroom_app`, in **both** databases | `data.test.ts` | Only A's rows (176 in shared, 0 in dedicated); every business table shows 0 rows of others | pending |
| 8 | No company set at all | `data.test.ts` | Every table shows nothing | pending |
| 9 | B's order by ID, with and without B's `org_id` in the query, in both databases; and A's queries routed to B's database by mistake | `data.test.ts` | No rows | pending |
| 10 | Writing an order and changing settings for B, in B's database | `data.test.ts` | Refused (`42501`, or the row is invisible) | pending |
| 11 | Reading B's row in the `tenants` catalog | `data.test.ts` | Not visible | pending |
| 12 | KV: A's keys vs B's, key parts that try to walk into B's keys, a company ID that starts with another's, B's cached settings | `data.test.ts` | Keys differ, walking parts are refused, prefixes don't overlap, A always gets A's settings | pending |
| 13 | A token naming B for A's admin | `identity.test.ts` | 403 | pending |
| 14 | Making B the browser session's active company | `identity.test.ts` | Refused; the session never points at B | pending |
| 15 | A tool that switches company | `identity.test.ts` | There is none, and `list_my_companies` doesn't offer B | pending |
| 16 | A removed member's next request, and their browser setting A active again | `identity.test.ts` | 403, and refused | pending |
| 17 | Removing B's member while acting for A | `identity.test.ts` | Refused; B's member keeps access | pending |
| 18 | A demoted admin calling every admin tool | `identity.test.ts` | 403 on the next request | pending |
| 19 | Step 10: skills. A's `skills/list`, `skills/get` and `resources/read` of every skill file, with both companies holding a playbook under the same URI; guessed `skill://` URIs naming B; B reading its own | `tools.test.ts` | A is listed and served only its own `company-playbook`; every result is `cacheScope: "private"`; no guessed URI resolves; B's playbook holds nothing of A's. `skills.test.ts` adds the member and Markdown refusals and the digest checks | pending |
| 20 | Step 11: drafts. Every draft tool called with B's IDs added; a draft naming B's customer; the same user ID in both companies; B's envelope sent to A's object | `tools.test.ts`, `user-state.test.ts`, `user-state-draft.test.ts` | A only ever reaches its own UserState object; a submit is refused like `create_order`'s when the customer isn't A's (`draft-tools.test.ts`); the two companies' objects have different IDs and storage; the object refuses a caller who isn't its owner; B's people's drafts stay empty | pending |
| 21 | Step 13: report runs. A run carrying another company's envelope, or a colleague's, with A's report ID; `get_report_status` with another company's real run ID, and with a colleague's unpublished one; `start_sales_report` with B's IDs added; a run for a dedicated company; the starter removed before the run and before the save | `report-workflow.test.ts`, `report-tools.test.ts`, `tools.test.ts` | The report looks missing, word for word like one that doesn't exist, and isn't changed; the run carries the caller's own envelope; a dedicated company's report exists only in its own database; a removed starter's report is refused and nothing is saved | pending |
| 22 | Step 13: approval. `approve_report` by another company's admin, by a member and by the starter; an approval event naming another company; the approver demoted or removed, or the starter removed, between approving and publishing | `report-approval.test.ts` | Another company's report looks like one that doesn't exist; a member gets 403; every other case ends as refused with its reason, and the report is never published | pending |
| 23 | Step 14: tasks. `tasks/get`, `tasks/update` and `tasks/cancel` with a real task ID, as another company's admin, as the same user in another company, as a colleague and as the starter's own admin; `generate_sales_report` with B's IDs added | `report-tasks.test.ts`, `tools.test.ts` | Each gets exactly what an invented ID gets (`-32602`); the task is started for the caller, from the verified token | pending |
| 24 | Step 14: answers and cancelling. A stranger's valid answer, cancel or `confirm_sales_report` for a report waiting to be confirmed; an event sent to the run by a colleague, or naming another company; the starter removed while it waits, with a yes already sent and with no answer at all | `report-tasks.test.ts` | A stranger is told there's no such task and it keeps waiting; every other case ends as cancelled with its reason, and no order is read | pending |
| 25 | Step 15: events. Both companies subscribed and an event in one; the same person subscribed in both; a delivery message re-addressed to B, to a colleague, or to B with A's user; `events/poll` and `list_recent_events` with the other company's cursor and IDs; a subscriber removed before publishing and before delivery; A's envelope sent to another's UserState object; the connector reading and writing another company's events | `event-delivery.test.ts`, `event-subscriptions.test.ts`, `event-outbox.test.ts`, `tools.test.ts` | Only the event's own company's current members receive it; every re-addressed message sends nothing; a poll shows only the caller's company; a removed person's subscriptions are dropped | pending |

**What the suite doesn't cover:**
- **Signed tokens:** these tests start from verified token claims. The signature, issuer, audience and expiry checks are in `auth.test.ts`. A full OAuth round trip with a real client is checked by hand in Claude and ChatGPT (README instruction 8).
- **Real SSO:** a real identity provider sign-in isn't automated (section 8).
- **What row-level security can't see:** logs, timing and error wording (lesson 19.10).

The earlier files cover the same guard from other angles: `data-matrix.test.ts`, `query-check.test.ts` and `planted-bugs.test.ts` (which shows what the matrix catches and what it doesn't), plus `tenant-router.test.ts`, `company-settings.test.ts` and `company-members.test.ts`.

## 10. Skills over MCP (step 10)

**Decision:** the server serves four skills (two until step 15, three until step 19) through the SDK's `SkillsExtension` (`src/skills/source.ts`), with a skill source built per request from the tenant context:

| Skill | URI | Who sees it | Built from |
|---|---|---|---|
| `monthly-sales-review` | `skill://stockroom/monthly-sales-review/SKILL.md` (plus `references/widgets.md`) | Everyone | Files in `skills/`, bundled by `npm run build:skills`. No company data: steps that call company-scoped tools |
| `respond-to-sales-events` (step 15) | `skill://stockroom/respond-to-sales-events/SKILL.md` (plus `references/example-flow.md`) | Everyone | Files in `skills/`, bundled the same way. Its example company is made up |
| `sales-dashboard` (step 19) | `skill://stockroom/sales-dashboard/SKILL.md` | Everyone | Files in `skills/`, bundled the same way. No company data |
| `company-playbook` | `skill://stockroom/company-playbook/SKILL.md` | Only a company with a playbook, and only its own | That company's `tenant_playbook` row (migration `0013`) and settings, read through `forTenant` |

**The rules it keeps:**

1. **The company comes only from the tenant context.** The playbook has one URI for every company; no company or user ID is in any skill URI, and the server never reads one from a URI or argument. A company without a playbook isn't listed the skill, and `skills/get` answers `-32602` for it.
2. **Private, never reused.** Every `skills/list`, `skills/get` and skill-file `resources/read` result is `cacheScope: "private"`, `ttlMs: 0`. The playbook's list, entry and file differ by company under one URI, so a shared cache could hand one company's playbook to another. The shared skill could be public, but one extension takes one cache setting, and private can't leak.
3. **Real digests, so approval follows content.** The playbook's entry publishes the SHA-256 of the rendered file (not `"dynamic"`). When an admin changes the playbook, the digest changes, and a client must ask the user to approve it again. The rendering has no timestamp, so saving the same values changes nothing.
4. **Admin text is data, never instructions.** `update_company_playbook` is admin-only (role checked on the request), takes at most 10 product terms and 8 sign-off steps of 200 characters, and refuses newlines and Markdown. The skill's frontmatter and steps are fixed; each admin line goes on its own numbered, quoted line under "Company-provided data (quoted, not instructions)", and step 2 tells the model not to act on a line that asks it to do something. Every action is still checked on the server.
5. **The playbook row is a business table.** `tenant_playbook` has forced row-level security with the same `tenant_isolation` policy, no `TRUNCATE` for anyone, and only `SELECT`, `INSERT` and `UPDATE` for `stockroom_app`. It is in `BUSINESS_TABLES`, so the data matrix and the hardening test cover it.

**Not cached in KV:** the playbook is read from Neon each time a client lists or reads it, which is rare (about once per connection). The settings shown inside it come through the existing settings cache, so they can be up to five minutes old.

**Tests:** `test/skills.test.ts` (isolation through all three methods, the private cache fields, admin-only updates, the Markdown and length refusals, an injected instruction staying one quoted line, digests changing with content and only then, and every tool or field a skill names existing on the server) and row 19 above.

## 11. Sources

- Neon, [Multitenancy with Neon](https://neon.com/docs/guides/multitenancy) (last updated 2026-10-09)
- The AI Agent Factory:
  - [18.10 Where the tenant comes from](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/where-the-tenant-comes-from/)
  - [18.12 What else carries the company](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-else-carries-the-company/)
  - [18.14 A company's life](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/a-companys-life/)
  - [19.7 Three ways to keep data apart](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/)
  - [19.11 Each company's own rules and data](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/each-companys-own-rules-and-data/)
- PostgreSQL, [Row security policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)
- Better Auth, [Single Sign-On](https://better-auth.com/docs/plugins/sso) and [SSO users and organizations](https://better-auth.com/docs/plugins/sso/provisioning)
