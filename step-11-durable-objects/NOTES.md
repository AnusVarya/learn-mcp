# Step 11 notes

Live `/mcp` URL: https://learn-mcp-step-11.anastoufiq-b.workers.dev/mcp

## Setup checklist (copied from step 10)

Done by Claude: code copied, step-10 names changed to step-11, old resource IDs replaced
with `REPLACE_WITH_...` placeholders in `wrangler.jsonc`, a new `.dev.vars` with its own
`BETTER_AUTH_SECRET`, and a passing typecheck. `compatibility_date` stays 2026-12-06,
the newest date the pinned Workers runtime supports (see the comment in `wrangler.jsonc`).

To do by hand, in a terminal in this folder:

- [ ] Neon Console: check the 10-branch limit. Delete graded steps' branches first if needed.
- [ ] Neon Console: create branch `step-11` from `step-10`, and `step-11-dev` from `step-10-dev`.
- [ ] `npm install`
- [ ] Copy `.env.example` to `.env` and fill it in with the `step-11-dev` strings (and your Neon test key).
- [ ] `npm run db:connector-password` on `step-11-dev`, then again on `step-11` with a different
      password (so step 11's Hyperdrive never shares step 10's password). Then `npm run db:status:all`.
- [ ] `npx wrangler d1 create learn-mcp-step-11-auth`. Put the ID in `wrangler.jsonc`.
- [ ] `npx wrangler d1 migrations apply learn-mcp-step-11-auth --local` and `--remote`
- [ ] `npx wrangler kv namespace create learn-mcp-step-11-config`. Put the ID in `wrangler.jsonc`.
- [ ] `npx wrangler hyperdrive create learn-mcp-step-11-neon --caching-disabled --connection-string="postgres://stockroom_app:PASSWORD@HOST/neondb?sslmode=require"`
      (the step-11 branch's direct host). Put the ID in `wrangler.jsonc`.
- [ ] `npx wrangler hyperdrive create learn-mcp-step-11-enterprise --caching-disabled --connection-string="postgres://stockroom_app:PASSWORD@HOST/stockroom_enterprise?sslmode=require"`
      Put the ID in `wrangler.jsonc`.
- [ ] `npm run typecheck` and `npm test`
- [ ] Before the first deploy: `npx wrangler secret put BETTER_AUTH_SECRET` (a new value, not step 10's).
- [ ] After first sign-in: find the new company IDs (`npx wrangler d1 execute learn-mcp-step-11-auth --remote --command "SELECT id, name FROM organization"`),
      then `npm run db:seed` and `npm run tenant:place` for each company.
- [ ] Add the step-11 `/mcp` URL as a new connector in Claude and ChatGPT. Keep the step-10 ones for grading.

## Reflection

<!-- Three lines in your own words. -->
- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
