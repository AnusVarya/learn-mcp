# Step 9: client test checklist

Test the deployed server (`https://learn-mcp-step-09.anastoufiq.workers.dev/mcp`) in each client. Tick a box when the check passes there. Write anything that fails or behaves differently in **Differences found** at the bottom, with the client, what you did and what you saw.

Use a **new chat** for each prompt, so earlier results don't steer the model. Your company needs the demo data loaded first (see the deploy steps).

| Client | How it's connected |
|---|---|
| Claude web (claude.ai) | Settings → Connectors → Add custom connector → the `/mcp` URL → sign in |
| Claude Desktop | The same connector (it follows your account). After each redeploy, fully quit and reopen it: it caches widget pages |
| ChatGPT (web) | A custom MCP app in developer mode, with the `/mcp` URL → sign in |

## 0. Setup

| # | Check | Claude web | Claude Desktop | ChatGPT |
|---|---|:-:|:-:|:-:|
| S1 | Sign-in completes and returns to the chat | [x] | [x] | [x] |
| S2 | The tool list includes `list_orders`, `get_sales_summary`, `open_order_form` and `create_order` | [x] | [x] | [x] |
| S3 | The first time a widget appears, note whether the client asks permission to show it, and what you chose | [x] | [x] | [x] |

## 1. Rendering

| # | Prompt or action | Expected | Claude web | Claude Desktop | ChatGPT |
|---|---|---|:-:|:-:|:-:|
| R1 | "Show me our latest orders." | Orders **table**: newest first, "20 of N orders", totals like "Rs 12,345", order numbers in monospace | [x] | [x] | [x] |
| R2 | Scroll inside the table | The header row stays put; the chat doesn't jump | [x] | [x] | [x] |
| R3 | "How have our sales gone month by month this year?" | **Column chart**, oldest month on the left, the total above it | [x] | [x] | [x] |
| R4 | "What are our top 5 products?" | **Bar chart**, biggest first, plus a grey "N other products" bar | [x] | [x] | [x] |
| R5 | Hover a bar or column | A tooltip with the exact revenue, share, orders and units | [x] | [x] | [x] |
| R6 | "Open a blank order form." | **Form**: a customer picker, one empty product line, Rs 0 | [x] | [x] | [x] |
| R7 | "Order 10 Basmati Rice 5kg and 5 Black Tea 950g for Gulshan Mart." | **Form** already filled in, with a running total | [x] | [x] | [x] |
| R8 | Make the window narrow (or use the phone app) | The table hides the City column; the chart shrinks to fit; nothing is cut off | [x] | [x] | [x] |
| R9 | After any widget, read the model's reply | Its words match what the widget shows (it gets the same data as text) | [x] | [x] | [x] |
| R10 | "What's our average order value?" | A text answer from `answer_business_question`, **no widget** | [x] | [x] | [x] |

## 2. Theming

| # | Check | Claude web | Claude Desktop | ChatGPT |
|---|---|:-:|:-:|:-:|
| T1 | Light mode: the widgets use the chat's own text colour, font and borders (no grey box that looks out of place) | [x] | [x] | [x] |
| T2 | Dark mode: all three widgets are readable: light text, visible borders, bars visible against the background | [x] | [x] | [x] |
| T3 | Switch light ↔ dark **with a widget on screen**: it changes without reloading | [x] | [x] | [x] |
| T4 | The selected chart button (Month / Product / Customer) and **Place order** stand out in both modes | [x] | [x] | [x] |

## 3. Tool callbacks (widget → host → `/mcp`)

| # | Action | Expected | Claude web | Claude Desktop | ChatGPT |
|---|---|---|:-:|:-:|:-:|
| C1 | In R1's table, press **Load more** until it's gone | Each press adds the next page, no order appears twice, "N of N orders" at the end. If the button never appears, note it: the client hasn't told the widget it can call tools | [x] | [x] | [x] |
| C2 | Then ask: "How many orders am I looking at now?" | The model knows the new count (the widget told it quietly) | [x] | [x] | [x] |
| C3 | In R3's chart, press **Product**, then **Customer**, then **Month** | The chart redraws each time; the total above it never changes | [x] | [x] | [x] |
| C4 | Then ask: "Which one is at the top?" | The model answers about the view on screen | [x] | [x] | [x] |
| C5 | In R7's form, press **Place order** | "Order SO-… placed" with the lines and total; the button can't be pressed twice | [x] | [x] | [x] |
| C6 | Then ask: "Did that go through?" | The model already knows the order number, and doesn't offer to place it again | [x] | [x] | [x] |
| C7 | Then: "Show me our latest orders." | The new order is first in the table | [x] | [x] | [x] |
| C8 | Check R7 again: did the model call `create_order` itself before you pressed the button? | It didn't: only the form placed the order | [x] | [x] | [x] |
| C9 | Sign in as a **second user** (their own company) and repeat R1 and R6 | They see only their own orders, customers and products, never yours | [x] | [x] | [x] |

## 4. Error states

| # | Action | Expected | Claude web | Claude Desktop | ChatGPT |
|---|---|---|:-:|:-:|:-:|
| E1 | "Show me orders from a customer called Nobody At All." | The table says "No orders match these filters." | [x] | [x] | [x] |
| E2 | "List orders from 2026-12-01 to 2026-01-01." | The tool's own message in red ("'from' … is after 'to' …"). The model may then fix the dates itself: note it | [x] | [x] | [x] |
| E3 | In a form, press nothing but look at **Place order** | Disabled, with "Choose a customer." under it; choosing a product twice isn't possible | [x] | [x] | [x] |
| E4 | Turn your internet off, press **Load more** or a chart button, then turn it back on and press again | "Couldn't load … Check your connection and try again." then it works | [x] | [x] | [x] |
| E5 | Turn your internet off and press **Place order**, then turn it back on | "…may or may not have been created…"; then ask for the latest orders to see which | [x] | [x] | [x] |
| E6 | Stop the response while a widget tool is running | "The request was cancelled." (or the widget doesn't appear): note which | [x] | [x] | [x] |

## Differences found

| Client | Check | What happened |
|---|---|---|
| All | All | None found: every check passed in Claude and ChatGPT |
