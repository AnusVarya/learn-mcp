# Architecture: the boundaries of this server

When coding agents write most of the code, nobody reads every line, so the shape of the server is what you govern (book lesson 15.10). These are its boundaries. Each one was decided in step 17, from what the code already did; step 21 dropped rule 2b with the Workers KV cache it governed. `scripts/check-architecture.sh` (`npm run check:architecture`, and in CI) searches the source for every rule a search can check. It fails, naming the rule, file and line, when it finds the thing outside the files the rule allows.

**Changing a rule.** Never change a rule and the code it governs in the same change. First change the rule here and in the script, with the reason, and commit that. Then change the code. A rule that fails on code nobody changed means either the rule is wrong or the code is: decide which before touching either.

## The layers

```
src/index.ts          the Worker: routes /mcp and sign-in
src/mcp-handler.ts    the MCP handler (createMcpHandler)
src/server.ts         builds the server for one request and registers the tools
  src/tools/          one file per tool: schemas, descriptions, annotations, and calls into the layers below
    src/inventory/  products, stock, suppliers and purchase orders: the SQL, always inside forTenant
    src/company/  src/confirm/  src/state/  src/audit/  src/observability/
    src/usage/    the per-company usage count and the plan check on every tool call
    src/billing/  plans, Stripe checkout and webhook (also called by src/index.ts and the /billing page)
      src/tenant/     who the caller is (from the verified token), their company, and every key and name that carries the company
      src/db/         the only way to Postgres: forTenant() opens a transaction with the company set
      src/auth/       Better Auth: sign-in, OAuth, scopes
      src/shared/     small modules that import nothing else from src/
widgets/              React widgets, bundled apart from the server into src/widgets/generated/
```

Tools sit at the top: they depend on the layers below, and nothing below depends on them. Business logic that two places need (a limit, a helper) lives in the layer below `tools/`, not in a tool.

## The rules

| # | Rule | Allowed in | Why |
|---|---|---|---|
| 1a | Only one file imports the database driver (`pg`) | `src/db/client.ts` | One place connects to Postgres, so every query goes through `forTenant` and its company setting. Covers tools, resources and widgets |
| 1b | Only one file begins, commits or rolls back a transaction | `src/db/client.ts` | A transaction opened anywhere else wouldn't have the company set, and row-level security would show it nothing, or the wrong thing if the setting leaked |
| 1c | Only one file calls `set_config` (sets `app.tenant_id`) | `src/db/client.ts` | The company is set once per transaction, as a parameter, from the verified tenant context, local to the transaction |
| 2a | Only the tenant helpers write a key or name starting `org:` | `src/tenant/keys.ts` | Durable Object names and rate-limit keys all start with the company, built by `tenantKey`, `tenantObjectName` and `companyObjectName` from the verified IDs, never from input |
| 2c | Only one file gets a `UserState` Durable Object | `src/state/user-state-stub.ts` | Every object is named by `tenantObjectName` from the verified tenant, and the object checks the name again |
| 3a | Only the auth module reads `BETTER_AUTH_SECRET` | `src/auth/` | It signs sessions and encrypts the token-signing key |
| 3b | Only the confirmation module reads `CONFIRMATION_KEY` | `src/confirm/confirm.ts` | It seals confirmations; nothing else should be able to make one |
| 3c | Only the database client reads a Hyperdrive connection string | `src/db/client.ts` | It holds the database password |
| 4 | Nothing imports from `src/tools/`, except the tools themselves and `src/server.ts` | `src/tools/`, `src/server.ts` | Tools are the top layer: if lower code imported a tool, changing a tool's schema or description could break a queue consumer or a Workflow |
| 5 | No tool input schema has a company or user field (`org_id`, `orgId`, `organizationId`, `tenant_id`, `tenantId`, `user_id`, `userId`) | Nowhere in `src/tools/` | The company and user come only from the verified token (AGENTS.md, Multi-tenancy). A field like this would let a caller name another company |

Other env values (bindings, `PUBLIC_URL`) aren't secrets, and any module may read them.

Before these rules were adopted, three files crossed rule 4. They were moved in a separate change: the order limits to `src/sales/order-limits.ts`, `untrusted()` to `src/shared/untrusted.ts`, and the tool-error type to `src/observability/error-type.ts`.

## What the check can't see

A search finds text, not behaviour. The top comment of `scripts/check-architecture.sh` lists what it misses, such as indirect access (`const { USER_STATE } = env`), strings built in pieces, and `scripts/` and `test/`, which run on your computer and use the owner's connection on purpose. The tests prove what a search can't: that tenancy holds at run time (`test/company-settings.test.ts`, `test/front-door.test.ts`), that keys are right (`test/tenant-keys.test.ts`), and that no secret reaches a log or a result (`test/secrets.test.ts`, `test/observability.test.ts`).
