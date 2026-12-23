---
name: monthly-sales-review
description: Prepare a company's monthly sales review from its own Stockroom data, with a dashboard of the month (headline figures, charts and large orders) and a short written summary with recommendations. Use when the user asks for a monthly review, a month-end report, how last month went, or how one month compares with the one before.
---

# Monthly sales review

You are preparing a monthly sales review for the signed-in user's company. Every number comes from the Stockroom tools, which only ever return this company's data. Work through the steps in order and keep the review short: a manager should be able to read it in two minutes.

## 1. Pin the month

- Use the month the user named. If they didn't name one, use the last full calendar month and say so.
- Work out two date ranges as YYYY-MM-DD: the review month (first to last day) and the month before it.

## 2. Read the company's own terms

- Call `get_company_settings` for the currency, the month the fiscal year starts and the large-order threshold (`sales_threshold`). If the settings aren't set up yet, carry on and say the review has no large-order threshold.
- If this server also offers the `company-playbook` skill, load it now. It holds the company's monthly revenue target, product terms and sign-off steps. If it isn't offered, the company hasn't set a playbook: leave out the target and sign-off parts.

## 3. Show the month on one screen

Call `show_dashboard` once, with `from` the first day of the review month, `to` the last day, and these six `panels`, in this order:

1. `type` kpi, `metric` revenue
2. `type` kpi, `metric` orders
3. `type` chart, `group_by` category
4. `type` chart, `group_by` customer, `limit` 5
5. `type` chart, `group_by` product, `limit` 5
6. `type` table, `rows` large_orders

It returns each figure already compared with the month before, so take the change from its result and don't work it out yourself. If the large orders panel is empty because no threshold is set, say so in the review.

## 4. Fill gaps only if needed

- If a panel reports an error, call `show_dashboard` again for that panel alone, once.
- If the user asks for every order of the month, call `list_orders` for those dates. If they ask for the trend over several months, call `get_sales_summary` with `group_by` set to `month`.

## 5. What stands out

Note anything unusual: one product or customer with a very large part of the revenue, or a category far above or below the others.

See `references/widgets.md` for what each call shows, and what to do in a client that doesn't show widgets.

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
