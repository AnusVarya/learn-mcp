# Step 19 design: intent-driven sales dashboard

Status: built. The live evaluation is still to do.

## The idea

The user asks in plain language. The model picks the panels, and the server fetches the numbers for the caller's company and draws them in one widget. The model never sends HTML, SQL, data or a company ID.

- **One new tool, `show_dashboard`**, and **one new widget, `dashboard`**, built from a small component library. A tool links to one widget, so combining views needs a widget that composes them.
- The four existing tools and widgets stay for single-purpose requests.

## `show_dashboard`

Input (strict Zod, read-only, scope `read`):

- `period`: `this_month`, `last_month`, `this_quarter`, `last_quarter`, `this_year`, `last_12_months`, or `from` and `to`.
- `panels`: 1 to 6, each one of these types:

| Panel | Options | Component | Data |
|---|---|---|---|
| `kpi` | metric: revenue, orders, units, average_order_value; change on the previous period | KPI card | Neon |
| `chart` | by month, product, customer, category, city; limit | Chart | Neon |
| `table` | large_orders, slow_products, repeat_customers; limit | Table | Neon (large_orders is a new query using `sales_threshold`) |
| `forecast` | 1 to 6 months, starting with the current one (default 4, which covers next quarter) | Chart, estimate dashed | Neon (new) |
| `draft` | none | Table | The user's Durable Object |
| `imports` | none | Status list | Neon |

Rules:

- The server turns `period` into dates, using the company's fiscal year start, and shows the dates used.
- "Previous period" means the same length of time just before.
- An unknown panel type or option is refused with a message listing the valid ones.
- A panel that fails or has no data says so; the others still show.
- The text result carries every figure, for clients without widgets.
- Names from the database are rendered as text and marked untrusted in the text result.
- Changing the period in the widget calls `show_dashboard` again and reports the new filter with `updateModelContext`.
- Limits: 6 panels, 24 chart groups, 20 table rows.

## Component library

KPI card (`kpi-card.tsx`), chart (`charts.tsx`), table (`data-table.tsx`), form (`form.tsx`) and report (`report.tsx`) in `widgets/shared/`, each with a `title`, `data`, `state` (ready, empty, error) and the host's theme. The sales chart, orders table, order form and report card are built on them. `src/widgets/catalog.ts` says when to pick each one; `show_dashboard`'s description should be written from it.

## Ten intents

| # | The user says | Tools | Skill | Widgets and panels |
|---|---|---|---|---|
| 1 | How did we do last quarter? | show_dashboard | sales-dashboard | dashboard: kpi revenue, orders, average; chart by month, by product |
| 2 | Prepare November's sales review | get_company_settings, show_dashboard | monthly-sales-review | dashboard: kpi revenue, orders; chart by category, by customer, by product; table large_orders |
| 3 | What sales should we expect next quarter? | show_dashboard | sales-dashboard | dashboard: forecast, chart by month |
| 4 | What's selling and what isn't? | show_dashboard | sales-dashboard | dashboard: chart by product; table slow_products |
| 5 | Who are our best customers, and where are they? | show_dashboard | sales-dashboard | dashboard: chart by customer, by city; table repeat_customers |
| 6 | Where's my import, and what's in my draft? | show_dashboard | sales-dashboard | dashboard: imports, draft |
| 7 | Chart revenue by month this year | get_sales_summary | none | sales chart |
| 8 | Show Gulshan Mart's orders this quarter | list_orders | none | orders table |
| 9 | Take an order for Gulshan Mart: 10 basmati rice | open_order_form | none | order form |
| 10 | Prepare this year's sales report | generate_sales_report, or start_sales_report then get_report_status | none | report card |

Not every question needs a screen: "Can we give a 10% discount?" uses `search_sales_policy` and answers in text.

## Forecast

A straight line fitted to the last 6 complete months, never below zero, labelled as an estimate with its method. With fewer than 6 months of orders it says it can't forecast.

## What changes

- `src/tools/show-dashboard.ts`, `src/sales/` (periods, forecast, large orders)
- `widgets/dashboard/`, `widgets/shared/`, `src/widgets/resources.ts`
- `src/server.ts`, `src/auth/scopes.ts`
- `skills/sales-dashboard/` (new), `skills/monthly-sales-review/`
- Tests: tenant isolation for every panel, roles, periods, forecast, refused input, tool contract snapshot
- `evals/prompts.json`: new prompts, so a new eval baseline

## Testing note

The demo orders run from December 2025 to November 2026, so "this month" in December 2026 is empty. That is a good empty-state test.
