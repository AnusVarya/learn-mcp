# Changelog

What changed in each version of Stockroom Inventory's MCP server.

## [1.0.0] - 2026-12-31

- Companies with two roles, Staff and Manager, sign-in, and invitations.
- Company settings: currency and time zone, stored per company under row-level security.
- Confirmations before destructive actions, an audit log and rate limits.
- Products, stock, suppliers and purchase orders, with stock table, reorder form, purchase-order card and dashboard widgets.
- Plans with a monthly usage limit per company, Stripe test-mode checkout outside the chat, and a plan card (`get_my_plan`, `upgrade_plan`).
- Threat model, security tests, staging environment and CI/CD; a plan limit is logged as `plan_limit`.
- A Workflow per purchase order that records reminders when approval or delivery is late.
