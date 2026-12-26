MCP URL: https://learn-mcp-step-20.anastoufiq-d.workers.dev/mcp

# Step 20 notes: billing and distribution

## Plans

| Plan | Price a month | Units a month |
| --- | --- | --- |
| Free | $0 | 100 |
| Team | $19 | 3,000 |
| Business | $79 | 20,000 |

Stripe runs in test mode only.

## Deploy (2026-12-26)

- Migration `0019_billing.sql` applied to the shared and enterprise databases.
- Team and Business prices created in Stripe test mode.
- Webhook added for `checkout.session.completed` and `customer.subscription.updated` / `deleted`.
- Worker deployed; `/billing` answers with its sign-in page.

## Test results

**Automated (2026-12-25, against a local Postgres):** all 15 billing tests passed, and all 74 test files in the full suite.

**By hand (2026-12-26):**

- ChatGPT, `get_my_plan` before the test: Free plan, 0 of 100 units used, resets on 2027-01-01.

| Check | Claude | ChatGPT |
| --- | --- | --- |
| Limit reached: what it said | 2026 report refused: 76 of 100 units used, 25 needed | 2023 report refused: 76 of 100 units used, 25 needed |
| Test purchase: link or URL prompt | Link to the `/billing` page; upgraded to Team | Not repeated: same company, already on Team |
| `get_my_plan` after the upgrade | Team plan, 76 of 3,000 units used | Team plan, 76 of 3,000 units used |

## Screenshots

- `claude.png`, `chatgpt.png`: the limit being reached.
- `claude-2.png`, `chatgpt-2.png`: `get_my_plan` after the test-mode upgrade.

## Reflection

What I learned:

What was hard and how I got past it:

What I will learn next on my own:
