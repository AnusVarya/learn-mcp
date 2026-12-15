# Widgets in a monthly review

The review uses two of the server's widgets. Each appears when its tool is called; there is nothing extra to request.

| Tool | Widget | Use it for |
|---|---|---|
| `get_sales_summary` | Sales chart | Revenue by month, product or customer |
| `list_orders` | Orders table | The month's orders, newest first |

- Show each widget once. Call `get_sales_summary` with `group_by` set to `month` for the chart the reader sees first; the product and customer calls add their own charts, so keep their `limit` small.
- Don't open the order form (`open_order_form`) during a review: a review doesn't create orders.
- Some clients don't show widgets. There, put the month's revenue and orders in a short Markdown table, and list at most five orders.
