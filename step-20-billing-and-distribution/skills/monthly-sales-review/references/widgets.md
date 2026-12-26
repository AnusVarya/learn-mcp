# Widgets in a monthly review

The review needs one screen: the dashboard. It appears when `show_dashboard` is called; there is nothing extra to request.

| Tool | Widget | Use it for |
|---|---|---|
| `show_dashboard` | Dashboard | The review itself: headline figures, three rankings and the large orders |
| `list_orders` | Orders table | Only if the user asks for every order of the month |
| `get_sales_summary` | Sales chart | Only if the user asks for a longer trend |

- Show the dashboard once. Don't repeat its figures with other charts or tables.
- Don't open the order form (`open_order_form`) during a review: a review doesn't create orders.
- Some clients don't show widgets. There, put the month's revenue and orders in a short Markdown table, and list at most five large orders.
