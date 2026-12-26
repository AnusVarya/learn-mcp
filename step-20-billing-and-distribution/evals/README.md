# Evals

> **Step 19 has no staging environment.** Where this file says staging, use production, and take care with anything that changes data. Deploys are by hand; CI only runs checks and tests.

Three ways the server is checked against what people actually ask, from cheapest to most realistic:

| File | What it checks | Run with | Costs |
|---|---|---|---|
| `retrieval.json`, `baseline.json` | Search by meaning finds the right policy rule, or abstains (step 8) | `npm test` (test embedder), `npm run eval:retrieval` (bge-m3) | Nothing / Workers AI allowance |
| `prompts.json` | Which tool, arguments and widget a real model picks for 30 prompts from a sales manager and staff | `npm run evals` | A little Claude API usage per run |
| `manual-pass.md` | Widgets, confirmations and client differences in claude.ai, Claude Desktop and ChatGPT | By hand | Your time |

`test/eval-set.test.ts` (part of `npm test`) checks `prompts.json` itself for free: every expected tool, widget and argument exists, the live prompts only reach read-only tools, and every tool is tested at least once.

## The dashboard evaluation (step 19)

`dashboard-prompts.json` has 20 realistic prompts, each with the tool, widget and panels expected. It measures whether the right screen appears, and it blocks nothing (the release gate below is separate).

1. Deploy, then connect the production `/mcp` URL in Claude and in ChatGPT as an admin of Margalla Mart. Reconnect if it was connected before, so the new tool shows.
2. Ask once: *Set our large-order threshold to 50,000 rupees* if no threshold is set, and *Start a draft order for Gulshan Mart with 5 Basmati Rice 5kg*, so d09 and d10 have something to show.
3. Start a new chat for each prompt in `dashboard-run.md` and write the result in that client's column.
4. `npm run evals:dashboard-score` counts them. `npm run evals:dashboard-sheet -- --force` starts a blank sheet for another round.

## Running `npm run evals`

1. **Deploy** the server (`npm run deploy`), so there is a public `/mcp` URL. The evals read its real `tools/list`, and the connector part calls it from Anthropic's servers. Until step 18 adds staging, this is your step 17 Worker, with its demo data.
2. **Get an access token** for it (it lasts an hour):
   1. `npx @modelcontextprotocol/inspector`
   2. Transport **Streamable HTTP**, URL `https://learn-mcp-step-17.<you>.workers.dev/mcp`.
   3. **Open Auth Settings**, then **Quick OAuth Flow**. Sign in, choose the company to test with, and allow.
   4. Copy the `access_token`.
3. **Put three values in `.env`** (not committed):
   ```
   ANTHROPIC_API_KEY=sk-ant-...
   EVALS_SERVER_URL=https://learn-mcp-step-17.<you>.workers.dev/mcp
   EVALS_MCP_TOKEN=<the access_token>
   ```
   `.dev.vars` works too, but `.env` is where this step's Node scripts read their secrets, and it keeps the API key out of the Worker's local environment and its generated types.
4. **Run it:**
   ```
   npm run evals                    # both parts
   npm run evals -- --choice-only   # only part 1
   npm run evals -- --runs 3        # part 1 three times, to see which choices are unstable
   npm run evals -- --only p06,p29  # just these prompts
   EVALS_MODEL=claude-opus-5-5 npm run evals   # another model (default claude-sonnet-5-5)
   ```

The results go to `evals/results/<date>-<time>.md`. They hold prompts, tool names and verdicts, never the data a tool returned, so you can commit them as evidence.

## Reading the results

- **pass**: the expected tool, with the expected arguments.
- **alt**: a tool listed in `also_ok`. Not wrong, but two tools answer the same prompt: a candidate for the tool-set review.
- **bad_args**: the right tool with a wrong or missing argument (the table says which).
- **wrong_tool** and **no_tool**: the model chose another tool, or none.
- **tool_error** (live part only): the tool was called but returned an error.

A model's choices vary between runs, so treat the pass count as a score to track over time, not as pass or fail. When `test/tool-contract.test.ts` shows a tool's description or schema changed, run the evals again before you commit.

## In CI: the release gate (step 18, zero-cost)

There's no Claude API key for this step, so the release gate runs on evidence you collect by hand, as [The Quratulain Zero-Cost AI Workflow](../../docs/quratulain-zero-cost-ai-workflow.md) allows. Before a production release, CI's `evals` job (`.github/workflows/step-19.yml`) runs `npm run evals:manual-gate`. It reads this release's sheet, `evals/manual-runs/v<version>.md`, and compares it with `evals/manual-baseline.json`. It stops the release when:

- the sheet is missing, or is for another version,
- a cell, the date or a model is left empty,
- the sheet's prompts aren't today's `prompts.json`,
- the run wasn't against staging,
- or a client's first-try passes dropped by more than `allowedDrop` (2) below the baseline.

**For each release:**

1. Once CI has deployed the release to staging, run `npm run evals:manual-sheet`. It writes `evals/manual-runs/v<version>.md`.
2. Connect the staging server in claude.ai and in ChatGPT, as Admin A in Margalla Mart. Type each of the 30 prompts, one new chat each.
3. In the sheet, write each client's **first-try** result: `pass`, `alt`, `fail: tool_name` or `fail: none`. Fill in the date and each client's model.
4. Commit the sheet and push. CI runs again, and the gate now finds the sheet. Then approve production.

Don't retry a prompt to improve its result: the first try is what the gate measures. If a miss shows a tool description needs work, fix it, bump the version, and run a new sheet for that release.

**The baseline.** Until there is one, every release is blocked. After your first complete sheet, run `npm run evals:manual-baseline`, review `evals/manual-baseline.json` in GitHub Desktop, and commit it. Raise it when the scores improve. Never lower it to let a change through. If you change `prompts.json`, record a new one.

**With a Claude API key** (optional, later): `npm run evals -- --runs 3` against staging, `npm run evals:gate` and `evals/ci-baseline.json` are the automatic version of the same gate. To use them in CI, change the `evals` job back to run them, with `ANTHROPIC_API_KEY` and a fresh `EVALS_MCP_TOKEN` as secrets.

**After the gate passes,** run `CROSS-CLIENT-TEST-PLAN.md` on staging before you approve the production deployment in GitHub.
