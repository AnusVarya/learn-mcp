# Verification: Stockroom Inventory, draft of 2026-12-31, uncommitted code

Method: `../docs/agentic-app-verification.md`. **Draft: only levels 1 and 2 have run, and not on a tagged commit.**

| Level | What ran | Result | Evidence |
| --- | --- | --- | --- |
| 1. Source code | Typecheck, architecture check (10 rules), dry-run builds for staging and production | pass | Local run. Your own review of the diff: not done yet |
| 2. Automated tests | 313 tests in 35 files, including cross-company, security and billing, on a local Postgres | pass | Local run; repeat in CI. The 25-prompt eval: not run |
| 3. Browser | 2027-01-01, staging: you tried the dashboard and order card in claude.ai by hand. No agent run yet | partial | `verification/browser/` |
| 4. Domain | Skipped on 2027-01-01 at your request. Six draft questions, no answers | not run | `verification/oracle.md` |

## Level 3 plan

- **Browser:** the browser built into the Claude app, driving claude.ai with the staging connector. It shows what a real user sees, and you sign in yourself.
- **Accounts:** only the test users in the two test companies. Claude never types a password.
- **Record:** the figures on screen, console errors, network failures and a screenshot per prompt.

## What failed and what I changed

Nothing yet. During levels 3 and 4, mismatches are listed here and **no code changes until you have read them**.

| # | Case | Expected | Got | Your decision |
| --- | --- | --- | --- | --- |
| 1 | Approve button on the order card, claude.ai | The server asks for the typed confirmation | Claude did not call the tool: it treated the button's message as coming from the app and asked for a typed "yes, approve PO 1". After that yes, the approval went through and you reported the confirmation worked | |

## What this does not prove

So far: only a first hand check on staging in claude.ai, in ChatGPT only a few prompts: the dashboard, stock table and order card (`chatgpt*.png`), no real Stripe calls, no real customer data or volumes.
