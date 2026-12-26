# Changelog

Every release of the Stockroom sales server (`learn-mcp-step-20`), newest first, in the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format. The version follows [Semantic Versioning](https://semver.org/), read for an MCP server (RELEASE-CHECKLIST.md, section 1):

- **MAJOR:** something a client or a saved chat relies on stops working. For example, a tool, argument or widget is removed or renamed, an argument becomes required, or a result changes shape.
- **MINOR:** something new that nothing has to change for, such as a tool, an optional argument, a widget or a setting.
- **PATCH:** a fix that keeps every tool's name, schema and result shape.

Before a release, move what's under **[Unreleased]** into a new dated section, bump the version in `package.json` and `src/version.ts`, and keep each section's first bullet short. It becomes the version's message on Cloudflare. `npm run release:upload:<env>` refuses a version with no dated section here.

## [Unreleased]

### Changed

- Copied from step 19 as `learn-mcp-step-20`, with its own resources in a third Cloudflare account.
- Plans (Free, Team, Business), a `/billing` page for admins with Stripe Checkout in test mode, and a signed Stripe webhook (migration 0019).
- Every tool call checks the company's plan and counts against its monthly units. A large report asks for confirmation first.
- A queued import or report stops at its next run-time check if the company's paid plan has ended since.

### Added

- `get_my_plan` with a plan card widget, and `upgrade_plan`, which opens Stripe Checkout outside the chat.
- `DISTRIBUTION.md`: directory checklist, privacy policy and terms drafts, reviewer test accounts and screenshot plan.
- `show_dashboard` and its widget: up to six panels (headline numbers, charts, tables, a sales forecast, the draft order, imports) on one screen, for a period the server turns into dates.
- A 20-prompt dashboard evaluation typed by hand into Claude and ChatGPT (`npm run evals:dashboard-sheet` and `evals:dashboard-score`).
- A `sales-dashboard` skill. `monthly-sales-review` now shows the month as one dashboard.

### Changed

- The widgets are built from one component library (KPI card, table, chart, form, report) with shared props and theming. They look and work as before.
- `generate_sales_report` and `start_sales_report` say they show a report card, and the widget resource descriptions say when to use each component.

## [1.0.0] - 2026-12-22

First release of step 19, copied from step 18.

### Changed

- Dev and production environments only, each with its own resources. No staging, and CI runs checks and tests without deploying.
