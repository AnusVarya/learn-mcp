# Step 14 notes

Live `/mcp` URL: https://learn-mcp-step-14.anastoufiq-b.workers.dev/mcp

## Tasks support in each client (17 December 2026)

- **Claude:** Anthropic lists Tasks as available on Pro, Max and Ultra plans (announced 24 November 2026). The
  report card (TaskStatus widget) showed the finished report: 175 orders, Rs 3,960,040.
- **ChatGPT:** it used the fallback tools. It opened `get_report_status`, and the card showed the same report
  with the same figures. It found the report that already existed instead of starting a second one.
- The [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) had no Tasks column in
  the copy read for this step (26 October 2026).

## Setup checklist (copied from step 13)

Done by Claude: code copied, step-13 names changed to step-14 (Worker, queues, Workflow, D1, KV
and Hyperdrive names), old resource IDs replaced with `REPLACE_WITH_...` placeholders in
`wrangler.jsonc`, and a new `.dev.vars` with its own `BETTER_AUTH_SECRET`. `compatibility_date`
stays 2026-12-06, the newest date the pinned Workers runtime supports (see the comment in
`wrangler.jsonc`). Files in `db/migrations/` are unchanged on purpose: applied migrations are
checksummed, so they are never edited.

To do by hand, in a terminal in this folder:

Cloudflare account and packages

- [x] `npx wrangler whoami` shows the `anastoufiq-b` account (steps 11 to 13 are there).
- [x] `npm install`

Neon (the project that holds `step-13`)

- [ ] Create branch `step-14` from `step-13`. It brings both databases, with migrations 0001 to 0015 applied.
- [ ] Copy `.env.example` to `.env`. Fill in both `MIGRATE_DATABASE_URL...` strings with the `step-14`
      host (not step 13's) and a new `CONNECTOR_PASSWORD`. Copy `NEON_PROJECT_ID`, `NEON_API_KEY` and
      the two `WORKERS_AI_...` values from step 13's `.env`.
- [ ] `npm run db:migrate:all` applies `0016_report_tasks.sql` to both databases (instruction 3). Run it before
      deploying: the new code needs its columns.
- [ ] `npm run db:connector-password`. Keep this password for Hyperdrive.
- [ ] Create branch `step-14-dev` from `step-14`. (If you made it before 0016 existed, run `npm run db:migrate:all` on it too.)
- [ ] Change `.env` to the `step-14-dev` host and a different `CONNECTOR_PASSWORD`, run
      `npm run db:connector-password`, and fill in both `CLOUDFLARE_HYPERDRIVE_LOCAL_...` strings.
- [ ] `npm run db:status:all` says both databases are up to date.

Cloudflare resources (put the four IDs in `wrangler.jsonc`; answer no if Wrangler offers to edit it)

- [x] `npx wrangler d1 create learn-mcp-step-14-auth`
- [x] `npx wrangler kv namespace create learn-mcp-step-14-config`
- [x] `npx wrangler queues create learn-mcp-step-14-order-imports`
- [x] `npx wrangler queues create learn-mcp-step-14-order-imports-dlq`
- [x] `npx wrangler hyperdrive create learn-mcp-step-14-neon --caching-disabled --connection-string="postgres://stockroom_app:PASSWORD@HOST/neondb?sslmode=require"`
      (the `step-14` branch's direct host and password, not `step-14-dev`)
- [x] `npx wrangler hyperdrive create learn-mcp-step-14-enterprise --caching-disabled --connection-string="postgres://stockroom_app:PASSWORD@HOST/stockroom_enterprise?sslmode=require"`
- [ ] `npx wrangler d1 migrations apply learn-mcp-step-14-auth --local`, then again with `--remote`

The Workflow needs no command: `npm run deploy` registers it.

Check

- [ ] `npm run typecheck` and `npm test`

Deploy (when ready)

- [x] `npx wrangler secret put BETTER_AUTH_SECRET` (a new value), then `npm run deploy`.
- [ ] Sign in once, then find the new company IDs:
      `npx wrangler d1 execute learn-mcp-step-14-auth --remote --command "SELECT id, name FROM organization"`
      (they differ from step 13's, so the rows copied from step 13 belong to none of them).
- [ ] With `.env` pointing at `step-14`, for each company: `npm run db:seed -- <orgId>`, then
      `npm run embed -- <orgId> <policy folder>`. For the dedicated company, first
      `npm run db:seed -- <orgId> HYPERDRIVE_ENTERPRISE` and
      `npm run tenant:place -- <orgId> dedicated HYPERDRIVE_ENTERPRISE "<reason>"`, then embed.
      Point `.env` back at `step-14-dev` afterwards.
- [x] Add the step 14 `/mcp` URL as a new connector in Claude and ChatGPT. Keep the step 13 ones for grading.

## Reflection

<!-- Three lines in your own words. -->
- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
