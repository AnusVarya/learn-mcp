# Evals

Three ways the server is checked against what people actually ask, from cheapest to most realistic:

| File | What it checks | Run with | Costs |
|---|---|---|---|
| `retrieval.json`, `baseline.json` | Search by meaning finds the right policy rule, or abstains (step 8) | `npm test` (test embedder), `npm run eval:retrieval` (bge-m3) | Nothing / Workers AI allowance |
| `prompts.json` | Which tool, arguments and widget a real model picks for 30 prompts from a sales manager and staff | `npm run evals` | A little Claude API usage per run |
| `manual-pass.md` | Widgets, confirmations and client differences in claude.ai, Claude Desktop and ChatGPT | By hand | Your time |

`test/eval-set.test.ts` (part of `npm test`) checks `prompts.json` itself for free: every expected tool, widget and argument exists, the live prompts only reach read-only tools, and every tool is tested at least once.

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
