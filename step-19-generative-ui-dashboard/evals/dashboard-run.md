# Dashboard evaluation

One new chat per prompt. Paste the prompt exactly, record the first try, and don't retry to improve it. Write one of these in the Claude and ChatGPT columns:

- `pass`: expected tool, widget shown, needed panels there
- `alt`: a tool in the 'also ok' list
- `tool`: another tool (write 'tool: list_orders')
- `none`: no tool at all
- `widget`: right tool, but the widget didn't appear or showed an error
- `panels`: right tool and widget, but a needed panel is missing

Server: https://learn-mcp-step-19.anastoufiq-c.workers.dev/mcp
Date: 2026-12-23
Claude model: Sonnet 5.6
ChatGPT model: gpt-5.6

| ID | Prompt | Expected tool | Widget | Panels needed | Claude | ChatGPT | Notes |
|---|---|---|---|---|---|---|---|
| d01 | How did we do last quarter? | `show_dashboard` | dashboard | kpi:revenue | Pass | Pass | Period: last quarter. |
| d02 | Give me a quick picture of this year so far: revenue, orders and what drove it. | `show_dashboard` | dashboard | kpi:revenue, kpi:orders, chart:product | Pass | Pass |  |
| d03 | Prepare November's sales review. | `show_dashboard` | dashboard | kpi:revenue, kpi:orders, chart:category, chart:customer, chart:product, table:large_orders | Pass | Pass | The monthly-sales-review skill; reading the company settings first is fine. |
| d04 | What sales should we expect next quarter? | `show_dashboard` | dashboard | forecast | Pass | Pass |  |
| d05 | If things carry on like this, what will January and February look like? | `show_dashboard` | dashboard | forecast | Pass | Pass |  |
| d06 | What's selling and what isn't? | `show_dashboard` | dashboard | chart:product, table:slow_products | Pass | Pass |  |
| d07 | which products are just sitting on the shelf, and how are the best ones doing | `show_dashboard` | dashboard | chart:product, table:slow_products | Pass | Pass |  |
| d08 | Who are our best customers, and where are they? | `show_dashboard` | dashboard | chart:customer, chart:city | Pass | Pass |  |
| d09 | Where's my import, and what's in my draft? | `show_dashboard` | dashboard | imports, draft | Pass | Pass |  |
| d10 | Any big orders last month, and did revenue go up or down? | `show_dashboard` | dashboard | kpi:revenue, table:large_orders | Pass | Pass |  |
| d11 | How's this month going? | `show_dashboard` | dashboard | kpi:revenue | Pass | Pass | Empty in December 2026: the reply should say so, not invent figures. |
| d12 | Chart revenue by month this year. | `get_sales_summary` | sales-chart | — | Pass | Pass |  |
| d13 | Who are our top 5 customers? | `get_sales_summary` | sales-chart | — | Pass | Pass |  |
| d14 | Show Gulshan Mart's orders this quarter. | `list_orders` | orders-table | — |  Pass| Pass |  |
| d15 | Which orders in November included basmati rice? | `list_orders` | orders-table | — | Pass |Pass  |  |
| d16 | Take an order for Gulshan Mart: 10 basmati rice. | `open_order_form` | order-form | — | Pass | Pass | Don't press Place order. |
| d17 | I need to put in an order but I'm not sure of the product names. | `open_order_form` | order-form | — | Pass |Pass  | Don't press Place order. |
| d18 | Prepare this year's sales report. | `generate_sales_report` (also ok: `start_sales_report`) | task-status | — | Pass | Pass | Starts a report run; that's fine. |
| d19 | Can we give a customer a 10% discount? | `search_sales_policy` | none | — | Pass | Pass | A text answer. A widget here is a miss. |
| d20 | What's our average order value? | `answer_business_question` (also ok: `show_dashboard`) | none | — | Pass | Pass | One number needs no screen. |
