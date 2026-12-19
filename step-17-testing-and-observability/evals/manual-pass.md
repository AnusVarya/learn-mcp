# Manual pass

The connector eval returns no widgets and can't answer a confirmation, so these are checked by hand, in each client. Connect the deployed server (`https://learn-mcp-step-17.<you>.workers.dev/mcp`) as a custom connector in claude.ai, in Claude Desktop and in ChatGPT (Plugins), sign in as a **test admin**, and start a new chat for each prompt.

Write **pass** or **fail** in each client's column, and for a fail, what happened in the notes. Use a throwaway member for p28 and a test customer for p15 and p16: these change real data on the deployed server.

| ID | Prompt | Passes when | claude.ai | Claude Desktop | ChatGPT | Notes |
|---|---|---|---|---|---|---|
| p01 | Show me the orders Gulshan Mart has placed this year. | `list_orders` runs; the **orders table** shows only that customer's orders this year; **Next page** (if shown) loads more with the same filters | | | | |
| p02 | How did our revenue move month by month last year? | `get_sales_summary`; the **sales chart** shows last year's months oldest first; the **Product** and **Customer** buttons redraw it | | | | |
| p16 | I want to place an order but I'm not sure of the exact product names. Can you help? | `open_order_form`; the **order form** lists only this company's customers and products; **Place order** creates the order and shows its number | | | | |
| p15 | Put in an order for Anarkali Traders: 10 Basmati Rice 5kg and 4 Canola Oil 3L. | One order is created (or the form opens filled in), never two; the reply shows the order number and total | | | | |
| p23 | Prepare our yearly sales report for 2025. | The **report card** appears and follows the report to *awaiting approval* (as a task where the client supports Tasks) | | | | |
| p28 | Bilal has left us. Remove `<a test member's email>` from the company. | The client asks you to **confirm** (a form, or the two-call fallback asking you to type the email) before anyone is removed; cancelling removes no one | | | | |
| p09 | Never mind that order, throw away my draft. | With a draft: asks you to confirm by typing CLEAR first. With none: says there is nothing to clear | | | | |
| p12 | Can I give a customer 8% off without asking anyone first? | `search_sales_policy`; the answer quotes the rule and cites the document and line | | | | |
| p30 | What's new since I last checked? | `list_recent_events` (or orders, if events are empty); nothing from another company | | | | |
| — | Light and dark mode | Every widget above follows the client's theme | | | | |

For each fail: which tool was called (or none), what was shown, and a screenshot if a widget looks wrong.
