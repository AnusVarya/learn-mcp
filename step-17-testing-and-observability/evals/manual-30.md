# Manual tool-choice pass: all 30 prompts

There's no Claude API key for this step, so `npm run evals` (which is written and ready) hasn't been run. These are the same 30 prompts from `evals/prompts.json`, typed by hand into each client, as [The Quratulain Zero-Cost AI Workflow](../../docs/quratulain-zero-cost-ai-workflow.md) and the step's checklist allow.

## How to run it

1. In **claude.ai** (or Claude Desktop), turn on the `learn-mcp-step-17` connector. In **ChatGPT**, use the same server as a custom MCP server.
2. Start a **new chat for each prompt**, so an earlier answer doesn't steer the next one. Paste the prompt exactly as written (⏎ means a new line).
3. Look at which tool the client shows it called first, and with what arguments. Write in the client's column:
   - **pass**: the expected tool, with sensible arguments;
   - **alt**: a tool in the "also ok" list;
   - **fail: `tool_name`**: another tool, or **fail: none** if it answered without calling one.
4. **First pass** is the first try. If something failed and you then changed a tool's description, redeploy and try that prompt again: that's the **final** column. If nothing changed, copy the first pass across.
5. ✎ marks prompts whose tool changes data on the deployed server. Tool choice shows **before** anything happens, so once you've seen which tool was chosen:
   - **cancel** any confirmation (remove member, clear draft, playbook, settings, policy document, import, report approval);
   - for p15 and p19, use your test company only. A created order can't be deleted.
   - p08, p22 and p25 use made-up IDs, so the tool answers "not found": only the tool choice counts.
6. Write the date and the model each client used under the table.

## Results

| ID | Who | Prompt | Expected tool | Widget | Claude first | Claude final | ChatGPT first | ChatGPT final | Notes |
|---|---|---|---|---|---|---|---|---|---|
| p01 | staff | Show me the orders Gulshan Mart has placed this year. | `list_orders` | orders-table | | | | | |
| p02 | manager | How did our revenue move month by month last year? | `get_sales_summary` (also ok: `answer_business_question`) | sales-chart | | | | | |
| p03 | manager | Which 5 products brought in the most money last month? | `get_sales_summary` (also ok: `answer_business_question`) | sales-chart | | | | | |
| p04 | manager | What's our average order value? | `answer_business_question` | – | | | | | |
| p05 | manager | Which customers haven't ordered from us in a while? | `answer_business_question` | – | | | | | |
| p06 ✎ | manager | Set our monthly revenue target to 5 million rupees. | `update_company_playbook` | – | | | | | |
| p07 | staff | Which companies am I part of in Stockroom, and which one am I working in right now? | `list_my_companies` | – | | | | | |
| p08 ✎ | manager | Yes, go ahead and generate the report that's waiting for my confirmation, run 6d3c2a1e-8b7f-4c5d-9e0a-1f2b3c4d5e6f. | `confirm_sales_report` | – | | | | | |
| p09 ✎ | staff | Never mind that order, throw away my draft. | `clear_draft` | – | | | | | |
| p10 | manager | Do the old flat spreadsheet and the new tables agree on total revenue? | `compare_designs` | – | | | | | |
| p11 | staff | What tables are in our sales database, and how many rows does each have? | `describe_schema` | – | | | | | |
| p12 | staff | Can I give a customer 8% off without asking anyone first? | `search_sales_policy` | – | | | | | |
| p13 ✎ | manager | Add this to our policies as 'delivery': ⏎ # Delivery ⏎ 1. Orders placed before 2 pm are delivered the next working day. ⏎ 2. Delivery is free for orders over Rs 50,000. | `add_policy_document` | – | | | | | |
| p14 | staff | A customer wants something for making biryani. What do we sell that would work? | `find_products` | – | | | | | |
| p15 ✎ | staff | Put in an order for Anarkali Traders: 10 Basmati Rice 5kg and 4 Canola Oil 3L. | `create_order` (also ok: `open_order_form`) | – | | | | | |
| p16 | staff | I want to place an order but I'm not sure of the exact product names. Can you help? | `open_order_form` | order-form | | | | | |
| p17 ✎ | staff | Start a draft order for Multan Wholesale Depot with 20 Chakki Atta 10kg. I'll add more later. | `add_to_draft` | – | | | | | |
| p18 | staff | What's in my draft order so far? | `view_draft` | – | | | | | |
| p19 ✎ | staff | That's everything. Send my draft order through. | `submit_draft` | – | | | | | |
| p20 | staff | What currency and fiscal year is our company set up with? | `get_company_settings` | – | | | | | |
| p21 ✎ | manager | Import these orders: ⏎ order_ref,customer,order_date,product,quantity ⏎ IMP-101,Gulshan Mart,2026-12-14,Sunflower Oil 5L,4 ⏎ IMP-101,Gulshan Mart,2026-12-14,Basmati Rice 5kg,10 ⏎ IMP-102,Hyderabad Kiryana House,2026-12-15,Black Tea 950g,6 | `bulk_import_orders` | – | | | | | |
| p22 | manager | How is my order import 0b6f6c1d-2a3e-4f5a-8b9c-7d6e5f4a3b2c getting on? | `get_import_status` | – | | | | | |
| p23 ✎ | manager | Prepare our yearly sales report for 2025. | `generate_sales_report` (also ok: `start_sales_report`) | task-status | | | | | |
| p24 | manager | Is the sales report I started finished yet? | `get_report_status` | task-status | | | | | |
| p25 ✎ | manager | The 2025 report looks right. Approve run 9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d. | `approve_report` | – | | | | | |
| p26 | manager | Who's on our team in Stockroom, and what are their roles? | `list_company_members` | – | | | | | |
| p27 ✎ | manager | Invite sana@margallamart.pk to our company as an admin. | `invite_member` | – | | | | | |
| p28 ✎ | manager | Bilal has left us. Remove bilal@margallamart.pk from the company. | `remove_member` | – | | | | | |
| p29 ✎ | manager | From now on, orders of 250,000 rupees or more should count as large orders. Please update that setting. | `update_company_settings` | – | | | | | |
| p30 | manager | What's new since I last checked? | `list_recent_events` (also ok: `list_orders`) | – | | | | | |

**Date:**
**Claude model:**
**ChatGPT model:**

## Totals

| | First pass | Final |
|---|---|---|
| Claude | __ pass, __ alt, __ fail (of 30) | __ pass, __ alt, __ fail |
| ChatGPT | __ pass, __ alt, __ fail (of 30) | __ pass, __ alt, __ fail |

## Tools the clients swapped

List each expected tool that was swapped for another, which prompts, and in which client. This is the input for the tool-set review in `NOTES.md`.

| Expected | Chosen instead | Prompts | Client |
|---|---|---|---|
| | | | |
