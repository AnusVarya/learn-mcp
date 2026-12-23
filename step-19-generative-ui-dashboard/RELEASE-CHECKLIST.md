# Release checklist

> **Step 19 has no staging environment.** Where this file says staging, use production, and take care with anything that changes data. Deploys are by hand; CI only runs checks and tests.

How a change to this server reaches production, one release at a time, and how to take it back. Copy sections 1 to 5 into a new entry in the [release log](#release-log) for every release, and tick them there.

```
push ─► check ─► main ─► staging ─► evals gate ─► cross-client plan ─► you approve
                                                                          │
   rollback ◄─ watch ◄─ 100% ◄─ watch ◄─ 50% ◄─ watch ◄─ 10% ◄─ upload (0%)
```

CI does everything up to **upload**. You move the traffic, watch and decide, because you can see what a client sees, and a script can't.

Commands run in `step-19-generative-ui-dashboard/`, signed in to your second Cloudflare account (`npx wrangler whoami`).

## 1. Version and changelog (before you merge to `main`)

- [ ] **Pick the version number.** Use `CHANGELOG.md`'s rules for an MCP server:
  - **MAJOR:** something a client or a saved chat relies on breaks (a tool, argument or widget removed or renamed, an argument made required, a result changing shape).
  - **MINOR:** something new that nothing has to change for.
  - **PATCH:** a fix that changes no tool's schema or result.

  If `test/tool-contract.test.ts` shows a changed snapshot, it's at least MINOR.
- [ ] **Bump it in both places:** `package.json` and `src/version.ts`. `npm test` fails if they differ.
- [ ] **Write the changelog entry.** Move **[Unreleased]** in `CHANGELOG.md` into `## [x.y.z] - YYYY-MM-DD`, with Added, Changed, Fixed, Security and Migrations groups as needed. Its first bullet becomes the version's message on Cloudflare, so keep it under 100 characters.
- [ ] **Migrations only add.** A rollback puts the old code back, but not the old schema or data. So in this release, only add (a table, a nullable column, an index). Drop or rename only in a later release, once no version you might roll back to still uses it. The same goes for D1 auth migrations.
- [ ] **Durable Object class changes go alone.** If this release adds, removes or renames a Durable Object class (`exports` in `wrangler.jsonc`), Cloudflare can't roll it out gradually or roll back across it. Release that change on its own, with nothing else in it, using a full deploy (`npm run deploy:production` after approval), and write "no rollback past this version" in the log.
- [ ] **Old and new versions must work side by side.** During a rollout, traffic is split across versions, so:
  - **Tool calls.** A client can list tools from one version and call on the other. Only add optional arguments and new tools.
  - **Background work.** Queue messages, report Workflow steps and the hourly sweep may be handled by either version. Only add fields to queue messages, and never rename a Workflow step.
- [ ] **Secrets.** Changing one? Do it while one version has 100% of the traffic: Cloudflare doesn't allow it during a split. A rollback keeps the current secret values.

## 2. Before you approve production

- [ ] The CI run for this commit is green up to **evals**. The release gate passed, and its summary shows the scores.
- [ ] `CROSS-CLIENT-TEST-PLAN.md` passed on staging in claude.ai, Claude Desktop and ChatGPT, with **no ❌ in section 7** (tenant isolation).
- [ ] `npm run release:status:production` shows the version production serves now. **Write its ID in the log: it's your rollback target.**
- [ ] Rollback is possible: no Durable Object class change between that version and this one (section 1).
- [ ] You have an hour to watch it. Don't release just before you stop for the day.
- [ ] Approve the **production** deployment in GitHub (Actions, the run, **Review deployments**). CI runs the migrations and uploads the version **with no traffic**.

## 3. Gradual rollout

`<new>` is the uploaded version's ID (the CI job's log, or `npx wrangler versions list --env production`). `<old>` is your rollback target.

- [ ] **Check the new version** before it gets any traffic. Send one request straight to it:
  ```
  curl -s https://learn-mcp-step-19.<you>.workers.dev/.well-known/oauth-protected-resource/mcp -H "Cloudflare-Workers-Version-Overrides: learn-mcp-step-19=\"<new>\""
  ```
  It should return JSON naming production's `/mcp` URL. On Windows, use `curl.exe` in PowerShell.
- [ ] **10%:** `npm run release:shift:production -- <new>@10% <old>@90% --message "v<x.y.z> 10%"`
  - Watch for **30 minutes**, or until at least 20 tool calls have run on the new version (section 4).
  - Each person's Durable Object (their draft and their rate limit) runs on one version at a time, so a person may move to the new version partway through.
- [ ] **50%:** `npm run release:shift:production -- <new>@50% <old>@50% --message "v<x.y.z> 50%"`. Watch for 30 minutes.
- [ ] **100%:** `npm run release:shift:production -- <new>@100% --message "v<x.y.z> 100%"`
- [ ] **Run section 8 of `CROSS-CLIENT-TEST-PLAN.md`** on production in claude.ai and ChatGPT.
- [ ] **Watch for another hour, then again the next day** (section 4): the hourly sweep, imports and reports.

At any stop, a signal in section 4's last column means **roll back now** (section 5), not "wait and see".

## 4. What to watch

All of it is in the Cloudflare dashboard, under **Workers & Pages → `learn-mcp-step-19` → Observability** (Logs and Traces). `OBSERVABILITY.md` explains every field.

- **Compare the versions.** Workers Logs records which version served each request (`$workers.scriptVersion.id`). During a split, group each query below by it and compare the new version with the old.
- **The dashboard's own view.** The Worker's **Deployments** page shows each version's share of traffic and its error rate.

| What | Logs or Traces query | Normal | Roll back when |
|---|---|---|---|
| Tool calls that broke | Logs: `event = "tool.call"` and `result = "failed"`, by version | None, or as many as the old version per call | **Any** on the new version that the old one doesn't have, or over 1% of its calls |
| Tool errors by kind | `event = "tool.call"` and `result = "error"`, grouped by `error_type` | `tool_error` and `forbidden` (people asking for what they can't have) | `database` or `unavailable` rising on the new version |
| Sign-in and scopes | `event = "audit.refused"`, grouped by `reason`; and 401s in invocation logs | A few | A jump in `insufficient_scope` or 401s: clients can't connect (check `PUBLIC_URL`) |
| Confirmations | `event = "confirm.misconfigured"` | None | **Any**: `CONFIRMATION_KEY` is missing in this environment |
| Speed | Traces: `mcp.tool`, by `mcp.tool.name` and version, p95 duration | About the old version's | Twice the old version's for any tool, for 10 minutes |
| Database | Logs: `logSafely` lines with `code`; Traces: failed `db.transaction` | None | `42501` (a missing RLS policy or grant), `25006`, `57014`. Look at the release's migration first: rolling back code doesn't fix a policy |
| Queues | `event` in `queue.unknown`, `import.dead_lettered`, `import.unreadable`, `events.delivery_failed`, `events.gave_up` | None, apart from webhooks to a client that's down | **Any** `queue.unknown` (a queue name doesn't match `RESOURCE_PREFIX`), or `import.unreadable` (the message shape changed) |
| Report Workflow | Traces: `workflow.step` with status `error`; Workflows page: failed instances | None | A step failing on the new version |
| Hourly sweep | `event = "events.sweep"`, or the `cron.sweep_outboxes` span, once an hour at :23 | Once an hour | Missing for two hours |
| Errors outside tools | Invocation logs with outcome `exception` or `exceededCpu` | None | Any on the new version |
| **Tenant isolation** | A person or client reports seeing another company's data | Never | **Immediately, whatever the numbers say**, then follow `SECURITY.md`'s incident steps |

## 5. Rollback

**When:** a section 4 signal, a broken widget or tool in the cross-client check, or any doubt about isolation. Roll back first and investigate afterwards. A rollback takes a minute, and you can release again any time.

- [ ] **Put the old version back:**
  ```
  npm run release:rollback:production -- <old> -m "Why, in a few words"
  ```
  This sends all traffic to `<old>`, whether you were at 10%, 50% or 100%. If Wrangler warns that secrets changed since `<old>`, read the list: the current values stay. Answer **y** only if `<old>` works with them.
- [ ] **Check it took:** `npm run release:status:production` shows `<old>` at 100%.
- [ ] **Check it works:** run section 8 of the test plan (S1 to S3) in claude.ai, and watch the section 4 signals fall back to normal.

**What a rollback does not undo:**

- **Data and schema.** Neon and D1 migrations, rows written, settings in KV. The bindings stay pointed at the same resources. That's why section 1 says migrations only add.
- **Durable Object class changes.** Cloudflare refuses to roll back across one.
- **Secret values.**
- **Work already in flight,** such as a queued import or a running report. It may finish on the old version: check `get_import_status` and `get_report_status`.

**Afterwards:**

- [ ] Write what happened in the release log: the signal, when you rolled back, and how long it took.
- [ ] Fix it forward as a new PATCH version (section 1). Don't redeploy the bad version.
- [ ] Staging keeps whatever `main` has. The next push to `main` redeploys it, so production and staging may differ until the fix ships.

Cloudflare keeps the 100 most recent versions to roll back to.

## 6. Practice rollback (a drill on staging)

Practise every few releases, and before the first real one. It uses staging and changes no data: it uploads the **same code** again as a new version, rolls it out, then rolls it back, both partway and fully.

Time it. The aim is under 5 minutes from "roll back now" to the old version serving everything.

1. **Note the starting point.** Write the version at 100% in the drill log as **A**.
   ```
   npm run release:status:staging
   ```
2. **Upload a drill version** with no traffic. It's tagged `v<x.y.z>-drill-<time>`. Write its ID as **B** (`npx wrangler versions list --env staging`).
   ```
   npm run release:upload:staging -- --drill
   ```
3. **Check B answers** before it gets traffic:
   ```
   curl -s https://learn-mcp-step-19-staging.<you>.workers.dev/.well-known/oauth-protected-resource/mcp -H "Cloudflare-Workers-Version-Overrides: learn-mcp-step-19-staging=\"<B>\""
   ```
4. **Start the rollout.** Then run the status command: it shows B at 10% and A at 90%.
   ```
   npm run release:shift:staging -- <B>@10% <A>@90% --message "drill: 10%"
   ```
5. **Roll back partway through.** Start your timer. The status shows A at 100%. Stop the timer and write the time.
   ```
   npm run release:rollback:staging -- <A> -m "drill: rollback from 10%"
   ```
6. **Go all the way, then roll back again:**
   ```
   npm run release:shift:staging -- <B>@100% --message "drill: 100%"
   ```
   Check the status shows B at 100%. Start the timer, then:
   ```
   npm run release:rollback:staging -- <A> -m "drill: rollback from 100%"
   ```
   Check the status shows A at 100%. Write the time.
7. **Check staging still works.**
   - In claude.ai, with the staging connector, run W1 from the test plan (the orders table).
   - In Logs, filter by `$workers.scriptVersion.id`: requests from the last few minutes should be served by A.
8. **Write it up** in the drill log below. One line in `NOTES.md` is enough: what you practised and how long it took.

## Release log

Newest first. One row per release or drill.

| Version | Date | Rollback target (old ID) | 10% | 50% | 100% | Outcome | Notes |
|---|---|---|---|---|---|---|---|
| | | | | | | | |

### Drill log

| Date | A (start) | B (drill) | Rollback from 10% | Rollback from 100% | Staging still works | Notes |
|---|---|---|---|---|---|---|
| 2026-12-21 | 08cc34fa | f2407732 (v1.0.0-drill-202612210938) | __ min __ s | __ min __ s | ☑ | Both rollbacks showed A at 100% on the next status check (last one at 10:08:53 UTC). After them, staging answered `list_my_companies` normally |
