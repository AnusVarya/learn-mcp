https://learn-mcp-step-18.anastoufiq-c.workers.dev/mcp

# Step 18 notes

## Environments

| | dev | staging | production |
| --- | --- | --- | --- |
| Worker | `learn-mcp-step-18-dev` (local) | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| Resources | local placeholders | its own D1, KV, Hyperdrive, queues, Workflow and Neon branch | its own, shared with nothing |
| Data | test data | two test companies, Margalla Mart (shared database) and Indus Wholesale (dedicated) | one company, Margalla Mart |

- **No custom domain.** This Cloudflare account has no domain, so staging and production stay on `workers.dev`, and production keeps the step's Worker name.
- **Secrets** are separate in each environment (Wrangler secrets and GitHub environment secrets). None is committed.

## Pipeline and releases

`.github/workflows/step-18.yml`: every push runs the checks and tests; `main` then deploys staging, runs the eval gate, and waits for my approval before production.

- **The first production release** was a full deploy from my computer (`npm run release:upload:production -- --first`), version `b91eb71f`. A Durable Object class can't be created by a gradual upload.
- **Later releases** are uploaded with no traffic, then rolled out by hand (`RELEASE-CHECKLIST.md`). Each needs a new version number.

## Eval gate: by hand

I have no Claude API key, so I typed the 30 eval prompts into claude.ai and ChatGPT against staging myself. Both chose the expected tool first time for 30 of 30 (claude.ai with Sonnet 5.6, ChatGPT with GPT-5, 2026-12-22). The sheet is `evals/manual-runs/v1.0.0.md`; CI checks it against `evals/manual-baseline.json`.

## Production check

Signed in to production, listed my company, then asked for sales by product and the discount policy in claude.ai (`claude.png`) and ChatGPT (`chatgpt.png`). Both showed the sales chart (175 orders, Rs 3,960,040) and quoted the policy. ChatGPT's answer left out the policy's lower limit for cooking oil and ghee.

The full checklist in `CROSS-CLIENT-TEST-PLAN.md` isn't filled in yet.

## What CI caught

The first run failed for two reasons. The workflow's database owner lacked `BYPASSRLS`, which Neon's owner has, so tests deadlocked. And some tests still expected tools to ignore extra arguments such as `org_id`; since step 16 they refuse them. I fixed the workflow and the tests.

## Rollback drill

Rollback drill on staging (2026-12-21): uploaded the same code as a drill version (f2407732), sent it 10% and then 100% of traffic, and rolled back to the previous version (08cc34fa) both times. I didn't record how long each rollback took. Staging still answered tool calls afterwards. Details in `RELEASE-CHECKLIST.md`, Drill log.

## Defence video

(add the link)

## Practice questions

Practice:

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
