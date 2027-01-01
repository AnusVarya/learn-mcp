# Client validation: Stockroom Inventory

**Status: skipped on 2027-01-01. Not run with any client.** Blank lines (`_..._`) are filled only from what the client actually says and does.

| | |
| --- | --- |
| Client | _business name, or "classmate playing a ..."_ |
| Real business or role-play | _say which_ |
| Who we spoke to (role) | _..._ |
| Interview date and length | _..._ |
| Demo date | _..._ |

This file goes into git. Write no phone numbers, addresses or real stock data, and ask before naming the business.

## 1. Discovery interview (30 minutes)

Ask about last week, not about our app. Do not show it yet. Write their words.

| Minutes | Ask | Notes |
| --- | --- | --- |
| 0-3 | What does the business sell, and who handles stock? | |
| 3-10 | How do you know today what is in stock? Show me the notebook, sheet or app. | |
| 10-15 | Tell me about the last time something ran out. What happened, and what did it cost? | |
| 15-20 | Walk me through your last order to a supplier, from noticing to delivery. Who approved it? | |
| 20-23 | How often is the count wrong, and how do you find out? | |
| 23-26 | How many products, suppliers, staff and places where stock is kept? | |
| 26-28 | What have you tried or paid for to fix this? What do you pay now? | |
| 28-30 | If one thing were fixed next month, what would it be? Do you use Claude or ChatGPT? | |

**Their main problem, in one sentence, in their words:** _..._

**Anything that does not fit what we built:** _..._

## 2. Proposal (one page)

**For:** _business_ &nbsp; **Date:** _..._

**Your problem:** _their sentence from above_

**What you get.** A stockroom you use by asking Claude or ChatGPT in plain words:

- Stock on hand and what is running low
- Products, suppliers and supplier prices
- Purchase orders: reorder form, manager approval, sent, delivery received
- A dashboard of low items, late orders and orders waiting
- Separate staff and manager rights, with a log of every change
- Your data kept separate from every other company's

**Not included:** sales, customers, invoices or accounting; barcode scanning; more than one stockroom; importing a spreadsheet; emails, reminders or password reset; offline use.

**What we need from you:** a Claude or ChatGPT account that accepts custom connectors (in ChatGPT, a Business or Enterprise/Edu plan), a list of products and suppliers, and one manager to approve orders.

**Setting up:** we add your company and invite your staff. You add products in chat.

**Price:** $19 a month for your company, any number of staff, 3,000 actions a month (one request to the app is usually one action). Free for up to 100 actions. You are invoiced by hand for now.

**This is a new product.** It has not run a real business yet. Keep your current record alongside it for the first month.

## 3. Price and the costs behind it

| Monthly cost for the whole service | Amount |
| --- | --- |
| Cloudflare Workers Paid | $5.00 |
| Neon database, 0.25 CU awake all month ($0.106 per CU-hour) | about $19.35 |
| Neon storage ($0.35 per GB-month) | under $1 |
| **Fixed total** | **about $25** |
| Card fee per $19 sale, if paid by Stripe (US card) | about $0.98 |

Two paying companies cover the fixed cost. Not counted: your setup and support time, currency conversion and tax. Reasoning and sources are in `NOTES.md`, "Suggested monthly price". Stripe does not take businesses registered in Pakistan.

**What the client said about the price:** _..._

## 4. Live demo and feedback

Use a test company on staging with made-up products. Follow the demo script in `NOTES.md`, then let them type.

| Moment | What they did or said | What it means | Change? |
| --- | --- | --- | --- |
| | | | |

**Would they use it? Would they pay $19?** _their answer_

## 5. Acceptance tests

Write them **before** the client tries the app, in their words. They type; you do not help. Mark `passed` or `failed` from the first try.

| # | "When I ..., I expect ..." (their words) | What they typed | What happened | Result |
| --- | --- | --- | --- | --- |
| 1 | | | | not run |
| 2 | | | | not run |
| 3 | | | | not run |
| 4 | | | | not run |
| 5 | | | | not run |

**Signed off by (role) and date:** _..._
