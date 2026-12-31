# Verification: Stockroom Inventory, draft of 2026-12-31, uncommitted code

Method: `../docs/agentic-app-verification.md`. **Draft: only levels 1 and 2 have run, and not on a tagged commit.**

| Level | What ran | Result | Evidence |
| --- | --- | --- | --- |
| 1. Source code | Typecheck, architecture check (10 rules), dry-run builds for staging and production | pass | Local run. Your own review of the diff: not done yet |
| 2. Automated tests | 306 tests in 34 files, including cross-company, security and billing, on a local Postgres | pass | Local run; repeat in CI. The 25-prompt eval: not run |
| 3. Browser | Nothing yet: staging is not deployed | not run | `verification/browser/` |
| 4. Domain | Nothing yet: your oracle cases are not written | not run | `verification/oracle.md` |

## Level 3 plan

- **Browser:** the browser built into the Claude app, driving claude.ai with the staging connector. It shows what a real user sees, and you sign in yourself.
- **Accounts:** only the test users in the two test companies. Claude never types a password.
- **Record:** the figures on screen, console errors, network failures and a screenshot per prompt.

## What failed and what I changed

Nothing yet. During levels 3 and 4, mismatches are listed here and **no code changes until you have read them**.

| # | Case | Expected | Got | Your decision |
| --- | --- | --- | --- | --- |

## What this does not prove

So far: nothing on Neon or Cloudflare, nothing in Claude or ChatGPT, no real Stripe calls, no real customer data or volumes.
