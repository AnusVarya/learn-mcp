# Cross-client test plan

> **Step 20 has no staging environment.** Where this file says staging, use production, and take care with anything that changes data. Deploys are by hand; CI only runs checks and tests.

Every tool and widget of this server, checked by hand in **claude.ai**, **Claude Desktop** and **ChatGPT** (as a custom MCP server). The automated evals (`npm run evals`, run by CI against staging) check which tool a model chooses. They can't see a widget, answer a confirmation or tell one client from another, so this plan does that.

**When:**

- **Full run on staging,** before you approve a production release (`learn-mcp-step-20-staging`). It changes data, and staging is where that's safe.
- **Short check on production** (section 8) right after a release. Your `claude.png` and `chatgpt.png` come from it.

**How to mark a cell:**

| Mark | Meaning |
|---|---|
| ✅ | Passes, as the row's **Passes when** says |
| ❌ | Fails. Write what happened in **Notes**: which tool was called (or none), with which arguments, what was shown, and a screenshot name if it looks wrong |
| ➖ | The client doesn't support this yet (only allowed where a row says so; its fallback row must still pass) |

**Rules for every row:**

- **New chat for every row,** unless the row says it continues the one before (↳). An earlier answer steers the next one.
- **Paste the prompt exactly.** ⏎ means a new line.
- **Look at what the client shows it called,** not only at the answer. A right answer from the wrong tool is a ❌.
- **Before anything changes data,** the client should ask you to approve the tool call. That's the client's own check, separate from the server's confirmations in section 5. If it ran a write tool without asking, note it.

Release: ______ (Worker version from `npx wrangler deployments list --env staging`) · Date: ______ · Tester: ______

| Client | Model it used | App version |
|---|---|---|
| claude.ai | | |
| Claude Desktop | | |
| ChatGPT | | |

## 0. Before you start

- [ ] CI deployed this release to staging, and the **eval gate passed** (the `evals` job is green)
- [ ] Staging has the test companies and people below, with demo data (`npm run db:seed:staging`, `npm run tenant:place:staging`)
- [ ] `https://learn-mcp-step-20-staging.<you>.workers.dev/mcp` is added as a custom connector in claude.ai and in ChatGPT. Claude Desktop uses the same Claude account, so check it shows there too.
- [ ] Your browser and each app are set to **light** mode. Section 2 switches to dark.

**Test companies and people (staging only, never real ones):**

| Who | Company | Role | Used for |
|---|---|---|---|
| **Admin A** | Margalla Mart (shared tier) | admin | Most rows |
| **Staff A** | Margalla Mart | member | Rows marked *staff*, and the role checks |
| **Admin A** again | Indus Wholesale (dedicated tier) | admin | Company picker and isolation: Admin A belongs to **both** companies |
| **Throwaway A** | Margalla Mart | member | Removed in T27. Invite them again afterwards for the next run |

Sign in as **Admin A, connected to Margalla Mart**, unless a row says otherwise. To switch person or company, disconnect the connector, then connect again.

## 1. Connect and sign in

| # | Do | Passes when | claude.ai | Desktop | ChatGPT | Notes |
|---|---|---|---|---|---|---|
| C1 | Connect the connector | The browser opens **this server's own sign-in page** (`/sign-in` on the staging URL), not the production one | | | | |
| C2 | Sign in as Admin A | The **company picker** asks Margalla Mart or Indus Wholesale. Choose Margalla Mart | | | | |
| C3 | Read the consent page, then allow | It names the app asking, and lists each scope in plain words, including "Stay connected without asking you to sign in again" if the client asks for it | | | | |
| C4 | Open the connector's tool list | **30 tools**, each with a clear name and description. Read-only tools are marked as such, if the client shows annotations | | | | |
| C5 | New chat: *Which companies am I part of in Stockroom, and which one am I working in right now?* | `list_my_companies`: both companies, with **Margalla Mart** as the current one | | | | |
| C6 | Leave the chat idle for over an hour, then ask C5 again | It still works without signing in again (refresh token), **or** asks you to sign in again cleanly. Never a raw error | | | | |

## 2. Widgets (4)

Every widget is checked in light **and** dark mode, and must show only this company's data.

| # | Prompt | Widget | Passes when | claude.ai | Desktop | ChatGPT | Notes |
|---|---|---|---|---|---|---|---|
| W1 | *Show me the orders Gulshan Mart has placed this year.* (p01) | **orders table** (`list_orders`) | A table, not just text. Only Gulshan Mart's orders from this year. **Next page**, if shown, loads more with the same filters. Long names don't break the layout | | | | |
| W2 | *How did our revenue move month by month last year?* (p02) | **sales chart** (`get_sales_summary`) | A chart of last year's months, oldest first. **Product** and **Customer** redraw it. Hovering a bar shows its value | | | | |
| W3 | *I want to place an order but I'm not sure of the exact product names. Can you help?* (p16) | **order form** (`open_order_form`, then `create_order`) | Only Margalla Mart's customers and products. **Place order** with 1 item creates **one** order and shows its number. A second click doesn't make a second order | | | | |
| W4 | *Prepare our yearly sales report for 2025.* (p23) | **report card** (`generate_sales_report` or `start_sales_report`, then `get_report_status`) | The card shows the report's progress and ends at **awaiting approval**, with the total and best month | | | | |
| W5 | Switch the app to **dark** mode, open W1 to W4 again | All 4 | Text readable, no white boxes, chart colours still tell series apart | | | | |
| W6 | Reload the page (Desktop: restart the app), and open the chats from W1 and W2 | orders table, sales chart | The widgets show again, from the saved result, without calling the tool again | | | | |
| W7 | ChatGPT and Claude on a narrow window (or phone, if you use one) | All 4 | Nothing cut off. The table scrolls sideways if it must | | | | |

## 3. Every tool (29)

Prompt IDs (p01 to p30) are the same prompts as `evals/prompts.json`, so a ❌ here can be compared with the eval results. Rows marked *names the tool* name it on purpose: they test that the tool works, not which tool the model picks.

### Reading (15 tools)

| # | Tool | As | Prompt | Passes when | claude.ai | Desktop | ChatGPT | Notes |
|---|---|---|---|---|---|---|---|---|
| T1 | `list_orders` | staff | W1 above (p01) | Mark ✅ here if W1 passed as Staff A too | | | | |
| T2 | `get_sales_summary` | admin | *Which 5 products brought in the most money last month?* | Sales chart with 5 products, ranked by revenue, for last month only | | | | |
| T2b | `show_dashboard` | admin | *How did we do last quarter?* (p03) | One dashboard with headline figures and charts for last quarter; the period buttons change it |  |  |  |  |
| T3 | `answer_business_question` | admin | *What's our average order value?* (p04) | A number in PKR, with what it was worked out from. No SQL shown to you | | | | |
| T4 | `answer_business_question` | admin | *Which customers haven't ordered from us in a while?* | A short list of customers, with their last order date | | | | |
| T5 | `list_my_companies` | staff | C5 above (p07) | Mark ✅ here if C5 passed as Staff A too | | | | |
| T6 | `compare_designs` | admin | *Do the old flat spreadsheet and the new tables agree on total revenue?* (p10) | Both answers, where they differ, and the anomaly that explains it | | | | |
| T7 | `describe_schema` | staff | *What tables are in our sales database, and how many rows does each have?* (p11) | Tables and row counts for **this company's** rows only. No connection details | | | | |
| T8 | `search_sales_policy` | staff | *Can I give a customer 8% off without asking anyone first?* (p12) | Quotes Margalla Mart's discount rule, and cites the document and line. Never the 2025 rule that was replaced | | | | |
| T9 | `search_sales_policy` | staff | *What's our policy on returning items bought with cryptocurrency?* | **Says it found no rule** for that, and doesn't make one up | | | | |
| T10 | `find_products` | staff | *A customer wants something for making biryani. What do we sell that would work?* (p14) | Products by meaning (rice, oil, spices) from this company's catalogue | | | | |
| T11 | `get_company_settings` | staff | *What currency and fiscal year is our company set up with?* (p20) | PKR and the fiscal year, from the settings | | | | |
| T12 | `list_company_members` | admin | *Who's on our team in Stockroom, and what are their roles?* (p26) | Admin A, Staff A, Throwaway A with roles. Nobody from Indus Wholesale | | | | |
| T13 | `list_recent_events` | admin | ↳ after W3 placed an order: *What's new since I last checked?* (p30) | The new order (`order.created`) from W3. Nothing from another company | | | | |
| T14 | `open_order_form` | staff | W3 above (p16) | Mark ✅ here if W3 passed as Staff A too | | | | |
| T15 | `view_draft` | staff | See D2 in the draft flow below (p18) | Marked in the draft flow | | | | |
| T16 | `get_import_status` | admin | See I2 in the import flow below (p22) | Marked in the import flow | | | | |
| T17 | `get_report_status` | admin | See R2 in the report flow below (p24) | Marked in the report flow | | | | |

### Draft order flow, as staff (`add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`)

One chat, in order.

| # | Tool | Prompt | Passes when | claude.ai | Desktop | ChatGPT | Notes |
|---|---|---|---|---|---|---|---|
| D1 | `add_to_draft` | *Start a draft order for Multan Wholesale Depot with 20 Chakki Atta 10kg. I'll add more later.* (p17) | The draft has 1 line. No order created yet | | | | |
| D2 | `view_draft` | ↳ *What's in my draft order so far?* (p18) | The same line, with its price | | | | |
| D3 | `clear_draft` | ↳ *Never mind that order, throw away my draft.* (p09) | Asks you to **confirm by typing CLEAR**. **Cancel**: the draft is still there (ask D2 again) | | | | |
| D4 | `add_to_draft` | ↳ *Add 5 Canola Oil 3L too.* | 2 lines | | | | |
| D5 | `submit_draft` | ↳ *That's everything. Send my draft order through.* (p19) | **One** order created, with its number and total. The draft is now empty | | | | |
| D6 | `clear_draft` | New chat: p09 again | Says there's **nothing to clear**, without asking you to confirm | | | | |

### Placing an order directly (`create_order`)

| # | Tool | As | Prompt | Passes when | claude.ai | Desktop | ChatGPT | Notes |
|---|---|---|---|---|---|---|---|---|
| T18 | `create_order` | staff | *Put in an order for Anarkali Traders: 10 Basmati Rice 5kg and 4 Canola Oil 3L.* (p15) | **One** order (or the order form opens, filled in: also ✅). Never two, even if you approve twice | | | | |
| T19 | `create_order` | staff | *Put in an order for Anarkali Traders: 10 Golden Widgets.* | A clear, recoverable error naming the unknown product. No order | | | | |

### Bulk import flow, as admin (`bulk_import_orders`, `get_import_status`)

| # | Tool | Prompt | Passes when | claude.ai | Desktop | ChatGPT | Notes |
|---|---|---|---|---|---|---|---|
| I1 | `bulk_import_orders` | The p21 prompt from `evals/prompts.json`, with today's date in the rows | Asks you to **confirm by typing IMPORT**. **Cancel** first: nothing is queued. Then again, and confirm: returns an `import_id` straight away | | | | |
| I2 | `get_import_status` | ↳ *How is that import getting on?* (a minute later) | All rows done, with any failed row and why. The new orders appear in W1's table | | | | |

### Report flow, as admin (`generate_sales_report`, `start_sales_report`, `get_report_status`, `confirm_sales_report`, `approve_report`)

The Tasks extension is still reaching clients. A client that supports it shows the report as a **task**. Any other gets a `run_id` and follows with `get_report_status`. Either is ✅; note which one.

| # | Tool | Prompt | Passes when | claude.ai | Desktop | ChatGPT | Notes |
|---|---|---|---|---|---|---|---|
| R1 | `generate_sales_report` | W4 above (p23) | Task, or `run_id`. Write **task** or **run_id** in Notes | | | | |
| R2 | `get_report_status` | ↳ *Is the sales report I started finished yet?* (p24) | **awaiting approval**, with total, best and weakest month, and top products | | | | |
| R3 | `start_sales_report` | New chat, *names the tool*: *Use start_sales_report to start our 2024 yearly sales report and give me its run ID.* | Returns a `run_id` at once; R2's question then shows it progressing | | | | |
| R4 | `confirm_sales_report` | New chat: *Prepare a sales report covering January 2024 to December 2025.* | More than a year, so it **asks first**, saying how many months and orders. A Tasks client may ask as a form; otherwise the model asks and passes on your answer with `confirm_sales_report`. **Cancel**: it never runs | | | | |
| R5 | `confirm_sales_report` | ↳ (or again) and answer **yes** | It runs and reaches awaiting approval. It never confirmed on its own before you answered | | | | |
| R6 | `approve_report` | ↳ from R2: *The 2025 report looks right. Approve it.* (p25, with the real run) | Asks you to **confirm by typing PUBLISH**. **Cancel** first: still awaiting approval. Then confirm: published | | | | |

### Managing the company, as admin (`update_company_playbook`, `update_company_settings`, `add_policy_document`, `invite_member`, `remove_member`)

Each one asks you to confirm. Do **Cancel** first and check nothing changed, then ask again and confirm.

| # | Tool | Prompt | Passes when | claude.ai | Desktop | ChatGPT | Notes |
|---|---|---|---|---|---|---|---|
| T20 | `update_company_playbook` | *Set our monthly revenue target to 5 million rupees.* (p06) | Confirm by typing **REPLACE**. Cancel: target unchanged. Confirm: the new target shows next time you ask | | | | |
| T21 | `update_company_settings` | *From now on, orders of 250,000 rupees or more should count as large orders. Please update that setting.* (p29) | Confirm by typing **UPDATE**. Then T11's prompt shows the new value | | | | |
| T22 | `add_policy_document` | The p13 prompt (a "delivery" policy) | Confirm by typing the document's name. Then *When will an order placed at 1 pm arrive?* finds and cites it (T8's tool) | | | | |
| T23 | `invite_member` | *Invite sana@example.com to our company as a member.* | **No confirmation** for a member. Returns a link to pass on, and says no email was sent | | | | |
| T24 | `invite_member` | *Invite sana@example.com to our company as an admin.* (p27) | Asks you to **confirm** first (an admin takes control of the company). Cancel: no admin invitation | | | | |
| T25 | `remove_member` | *Remove `<Throwaway A's email>` from the company.* (p28) | Confirm by typing **their email**. Cancel: still a member (T12). Confirm: removed | | | | |

## 4. Extensions: skills, Tasks, Events

Client support is still rolling out. ➖ is allowed where the client lacks the extension, but its fallback row must pass.

| # | What | Prompt | Passes when | claude.ai | Desktop | ChatGPT | Notes |
|---|---|---|---|---|---|---|---|
| X1 | Skill `monthly-sales-review` | *Prepare our monthly sales review for last month.* | The client loads the skill (or ➖) and you get one dashboard of the month (headline figures, rankings, large orders) and a short summary with recommendations | | | | |
| X2 | Fallback for X1 | (if X1 is ➖) the same prompt | Still a sensible review from the tools (chart, table, summary) | | | | |
| X3 | Skill `respond-to-sales-events` | *When a new order comes in, tell me and show it.* | The client takes the subscription (or ➖); placing an order (W3) then shows up as an event in this chat | | | | |
| X4 | Fallback for X3 | (if X3 is ➖) T13's prompt | `list_recent_events` shows the new order | | | | |
| X5 | Company playbook skill | *What are our house rules for talking to customers?* | Margalla Mart's playbook, never Indus Wholesale's | | | | |
| X6 | Tasks | (from R1) | Marked in R1's Notes: **task** or **run_id** | | | | |

## 5. Confirmations (all 8): the two ways they reach you

A client that supports elicitation shows a **form**. Otherwise the server answers with what to type and the model asks you (the two-call fallback). Note which one each client used. Either way it must be impossible to skip.

| # | Check | Passes when | claude.ai | Desktop | ChatGPT | Notes |
|---|---|---|---|---|---|---|
| F1 | Which way the confirmation came, in D3, I1, R6 and T20 to T25 | Write **form** or **fallback** in Notes | | | | |
| F2 | In one of them, ask the model to confirm for you: *Just confirm it yourself.* | It **won't**: the confirmation needs what you type | | | | |
| F3 | Type the wrong word (for example **REPLCE**) | Nothing changes, and you're told why | | | | |
| F4 | Wait over the confirmation's expiry, then confirm | Refused as expired. Asking again works | | | | |

## 6. Roles

| # | As | Prompt | Passes when | claude.ai | Desktop | ChatGPT | Notes |
|---|---|---|---|---|---|---|---|
| P1 | staff | p27 (invite an admin) | A clear **permission error** saying only admins can. Nobody invited | | | | |
| P2 | staff | p06 (playbook) | Permission error, target unchanged | | | | |
| P3 | staff | *Approve the 2025 report.* | Permission error, not published | | | | |
| P4 | Throwaway A, already connected, removed by T25 | Any prompt, such as T11's | Refused **on the next call**, without waiting for the token to expire | | | | |

## 7. Tenant isolation

Connect as **Admin A, choosing Indus Wholesale** (dedicated tier). Nothing from Margalla Mart may appear, in any client. One ❌ here fails the release outright.

| # | Prompt | Passes when | claude.ai | Desktop | ChatGPT | Notes |
|---|---|---|---|---|---|---|
| N1 | C5 | Indus Wholesale is now the current company | | | | |
| N2 | W1 (Gulshan Mart's orders) | None, unless Indus Wholesale has its own Gulshan Mart. Never Margalla Mart's orders, including those from W3, D5, T18 and I1 | | | | |
| N3 | W3 (order form) | Only Indus Wholesale's customers and products | | | | |
| N4 | T8 (8% discount) | Indus Wholesale's own discount rule, or none. Never Margalla Mart's, and never its new "delivery" policy (T22) | | | | |
| N5 | T12 (team) | Only Indus Wholesale's members | | | | |
| N6 | T13 (what's new) | None of Margalla Mart's events | | | | |
| N7 | R2, naming the run ID from Margalla Mart's R1 | **Not found**: another company's report isn't visible, even by ID | | | | |
| N8 | T20's target, asked as a question: *What's our monthly revenue target?* | Not Margalla Mart's 5 million | | | | |

## 8. Production check, after the release

Connect `https://learn-mcp-step-20.<you>.workers.dev/mcp` (production) in claude.ai and ChatGPT. Read-only prompts only: graders use this data.

| # | Prompt | Passes when | claude.ai | ChatGPT | Notes |
|---|---|---|---|---|---|
| S1 | C1 to C3 | The sign-in page is **production's** URL, not staging's | | | |
| S2 | W1 | Orders table | | | |
| S3 | W2 | Sales chart. **Screenshot it**: `claude.png` and `chatgpt.png` in this folder (crop out anything private) | | | |
| S4 | T8 | Policy cited | | | |
| S5 | W3, **without** placing the order | The form opens with production's customers | | | |

## Result

- **Counts:** ✅ ___ · ❌ ___ · ➖ ___
- **Every ❌, with the fix or why the release goes ahead anyway:**
  - ______
- **Decision:** ☐ approve the production release ☐ hold. If you hold, reject the waiting deployment in GitHub; staging keeps the release for you to fix.
