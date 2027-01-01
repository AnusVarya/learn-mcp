# Client validation: Stockroom Inventory

**DEMO ONLY. Claude invented the client and the interview below on 2027-01-02 because there is no client. Nobody was interviewed, shown the app or asked about the price.** Replace it with a real or role-played interview before using it as evidence.

| | |
| --- | --- |
| Client | "Noor Traders", an invented grocery wholesaler (demo) |
| Real business or role-play | Neither: written by Claude |
| Who we spoke to (role) | Nobody. The invented speaker is the owner |
| Interview date and length | No interview held |
| Demo date | _..._ |

This file goes into git. Write no phone numbers, addresses or real stock data, and ask before naming the business.

## 1. Discovery interview (30 minutes)

**Invented sample answers.** For a real interview, ask about last week, not about our app, and write their words.

| Minutes | Ask | Notes |
| --- | --- | --- |
| 0-3 | What does the business sell, and who handles stock? | "We sell oil, rice, sugar and tea to small shops. My one assistant and I handle the stock." |
| 3-10 | How do you know today what is in stock? Show me the notebook, sheet or app. | "A register, and an Excel sheet I update at night if I have time." |
| 10-15 | Tell me about the last time something ran out. What happened, and what did it cost? | "Sugar ran out last week. Two shops bought from someone else." |
| 15-20 | Walk me through your last order to a supplier, from noticing to delivery. Who approved it? | "I noticed the shelf was thin and phoned the supplier. I approve everything, but nobody writes down the date it should come." |
| 20-23 | How often is the count wrong, and how do you find out? | "The sheet is often wrong. We find out when we count, or when a customer is waiting." |
| 23-26 | How many products, suppliers, staff and places where stock is kept? | "About 40 products, 3 suppliers, 2 people, one store room." |
| 26-28 | What have you tried or paid for to fix this? What do you pay now? | "We tried an app. It had too many screens, so we stopped." |
| 28-30 | If one thing were fixed next month, what would it be? Do you use Claude or ChatGPT? | "I want to know what to order and which delivery is late. I sometimes use ChatGPT." |

**Main problem (invented):** "I find out we are out of something, or a delivery is late, only when it has already cost me a sale."

**Does not fit what we built (from the invented answers):** no spreadsheet import, so about 40 products are added in chat; no alerts are sent, so someone has to ask.

## 2. Proposal (one page)

**For:** Noor Traders (invented) &nbsp; **Date:** 2027-01-02, demo draft

**Your problem:** you learn that stock has run out, or a delivery is late, after it has cost you a sale.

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

**The five tests are invented samples, not run.** Write real ones **before** the client tries the app, in their words. They type; you do not help. Mark `passed` or `failed` from the first try.

| # | "When I ..., I expect ..." (their words) | What they typed | What happened | Result |
| --- | --- | --- | --- | --- |
| 1 | When I ask what is running low, I expect only the items at or below their reorder level, and to see if more is already coming. | To type: What's running low? | | not run |
| 2 | When I say we sold some tea, I expect the stock to go down by exactly that much. | To type: We just sold 3 packs of tea. | | not run |
| 3 | When a delivery is late, I expect to be told which supplier and how many days. | To type: Which orders are late? | | not run |
| 4 | When my assistant tries to approve an order, I expect it to be refused. | To type: Approve PO 1. (signed in as staff, on a fresh company) | | not run |
| 5 | When I want to reorder, I expect a list I can change, and nothing ordered until I say. | To type: Reorder from Indus Foods. | | not run |

**Signed off by (role) and date:** _..._
