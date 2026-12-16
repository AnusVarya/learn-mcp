# Step 13 notes

Live `/mcp` URL: (not deployed yet) https://learn-mcp-step-13.anastoufiq-b.workers.dev/mcp

## Setup checklist (copied from step 12)

Done by Claude: code copied, step-12 names changed to step-13 (including both queue names),
old resource IDs replaced with `REPLACE_WITH_...` placeholders in `wrangler.jsonc`, and a new
`.dev.vars` with its own `BETTER_AUTH_SECRET`. `compatibility_date` stays 2026-12-06, the newest
date the pinned Workers runtime supports (see the comment in `wrangler.jsonc`).
`db/migrations/0014_order_imports.sql` still names the step 12 queue in a comment, on purpose:
applied migrations are checksummed, so they are never edited.

This step's Neon branches are in a new Neon project, because the previous one was close to the
free plan's 10-branch limit. A branch can't be made from another project's `step-12`, so the
database starts empty: the migrations build it, and the companies are seeded again.

To do by hand, in a terminal in this folder:

Cloudflare account and packages

- [ ] `npx wrangler whoami` shows the `anastoufiq-b` account (steps 11 and 12 are there).
- [ ] `npm install`

Neon (the new project; keep its default branch empty, because `npm test` starts from it)

- [ ] Create branch `step-13` from the default branch.
- [ ] On `step-13`, add a second database named `stockroom_enterprise`, with the same owner role.
- [ ] Copy `.env.example` to `.env`. Fill in both `MIGRATE_DATABASE_URL...` strings for `step-13`,
      a new `CONNECTOR_PASSWORD`, and `NEON_PROJECT_ID` and `NEON_API_KEY` from the NEW project.
      Copy the two `WORKERS_AI_...` values from step 12's `.env`.
- [ ] `npm run db:migrate:all`, then `npm run db:connector-password`. Keep this password for Hyperdrive.
- [ ] Create branch `step-13-dev` from `step-13` (it brings the tables and both databases).
- [ ] Change `.env` to the `step-13-dev` host and a different `CONNECTOR_PASSWORD`, run
      `npm run db:connector-password`, and fill in both `CLOUDFLARE_HYPERDRIVE_LOCAL_...` strings.
- [ ] `npm run db:status:all` says both databases are up to date.

Cloudflare resources (put the four IDs in `wrangler.jsonc`; answer no if Wrangler offers to edit it)

- [ ] `npx wrangler d1 create learn-mcp-step-13-auth`
- [ ] `npx wrangler kv namespace create learn-mcp-step-13-config`
- [ ] `npx wrangler queues create learn-mcp-step-13-order-imports`
- [ ] `npx wrangler queues create learn-mcp-step-13-order-imports-dlq`
- [ ] `npx wrangler hyperdrive create learn-mcp-step-13-neon --caching-disabled --connection-string="postgres://stockroom_app:PASSWORD@HOST/neondb?sslmode=require"`
      (the `step-13` branch's direct host and password, not `step-13-dev`)
- [ ] `npx wrangler hyperdrive create learn-mcp-step-13-enterprise --caching-disabled --connection-string="postgres://stockroom_app:PASSWORD@HOST/stockroom_enterprise?sslmode=require"`
- [ ] `npx wrangler d1 migrations apply learn-mcp-step-13-auth --local`, then again with `--remote`

Check

- [ ] `npm run typecheck` and `npm test`

Deploy (when ready)

- [ ] `npx wrangler secret put BETTER_AUTH_SECRET` (a new value), then `npm run deploy`.
- [ ] Sign in once, then find the new company IDs:
      `npx wrangler d1 execute learn-mcp-step-13-auth --remote --command "SELECT id, name FROM organization"`
- [ ] With `.env` pointing at `step-13`, for each company: `npm run db:seed -- <orgId>`, then
      `npm run embed -- <orgId> <policy folder>`. For the dedicated company, first
      `npm run db:seed -- <orgId> HYPERDRIVE_ENTERPRISE` and
      `npm run tenant:place -- <orgId> dedicated HYPERDRIVE_ENTERPRISE "<reason>"`, then embed.
      Point `.env` back at `step-13-dev` afterwards.
- [ ] Add the step 13 `/mcp` URL as a new connector in Claude and ChatGPT. Keep the step 12 ones for grading.

## Reflection

<!-- Three lines in your own words. -->
- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
