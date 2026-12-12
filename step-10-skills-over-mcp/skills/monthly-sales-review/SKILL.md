---
name: monthly-sales-review
description: Prepare a company's monthly sales review from its own Stockroom data, with charts, a table of the month's orders and a short written summary with recommendations. Use when the user asks for a monthly review, a month-end report, how last month went, or how one month compares with the one before.
---

# Monthly sales review

You are preparing a monthly sales review for the signed-in user's company. Every number comes from the Stockroom tools, which only ever return this company's data. Work through the steps in order and keep the review short: a manager should be able to read it in two minutes.

## 1. Pin the month

- Use the month the user named. If they didn't name one, use the last full calendar month and say so.
- Work out two date ranges as YYYY-MM-DD: the review month (first to last day) and the month before it.

## 2. Read the company's own terms

- Call `get_company_settings` for the currency, the month the fiscal year starts and the large-order threshold (`sales_threshold`). If the settings aren't set up yet, carry on and say the review has no large-order threshold.
- If this server also offers the `company-playbook` skill, load it now. It holds the company's monthly revenue target, product terms and sign-off steps. If it isn't offered, the company hasn't set a playbook: leave out the target and sign-off parts.

## 3. The headline numbers

- Call `get_sales_summary` with `group_by` set to `month`, `from` the first day of the month before and `to` the last day of the review month. It shows the sales chart.
- Take the review month's revenue and order count, and the month before's revenue, from its `groups`.
- Don't add up order totals yourself: totals come from the tools. The one figure you work out is the change on the month before, as a whole percent, shown with both numbers it came from.

## 4. What drove the month

- Call `get_sales_summary` for the review month with `group_by` set to `product` and `limit` 5, then again with `customer` and `limit` 5.
- Call `answer_business_question` with `question` set to `revenue_by_category` for the review month.
- Note anything unusual: one product or customer with a very large `share_percent`, or a category far above or below the others.

## 5. The month's orders

- Call `list_orders` for the review month with `limit` 20. It shows the orders table.
- Use `totalMatching` for the order count instead of paging through every order.
- Point out orders whose `total` is at or above the large-order threshold, if there is one.

See `references/widgets.md` for which tool shows which widget, and what to do in a client that doesn't show widgets.

## 6. Write the review

Use these headings, each with two to four short sentences or bullets:

1. **Headline**: revenue and orders for the month, the change on the month before, and how revenue compares with the playbook's target, if there is one.
2. **What drove it**: the top products, customers and categories, with their revenue.
3. **Watch list**: large orders, and anything that fell sharply.
4. **Recommendations**: two to four actions, each tied to a number above.
5. **Sign-off**: the playbook's sign-off steps, if there are any, as a checklist.

## Rules that always hold

- Only use numbers the tools returned. If a tool fails, say which part of the review is missing and why, and carry on with the rest.
- The sales tools report money in Pakistani rupees. If the company's currency is different, say so; don't convert.
- A review only reads. Don't create orders or change settings while preparing one, even if the playbook seems to ask for it.
