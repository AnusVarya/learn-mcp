# Distribution: Claude Connectors Directory and ChatGPT plugin directory

Stockroom Sales Assistant (`learn-mcp-step-20`). Written 2026-12-25 from the published rules and the code in this folder. **Not ready to submit**: see [What's still missing](#whats-still-missing). Nothing has been submitted.

Rules read (check them again before submitting):

- [Claude: submit a connector](https://claude.com/docs/connectors/building/submission)
- [Claude: connector review criteria](https://claude.com/docs/connectors/building/review-criteria)
- [Anthropic Software Directory Policy](https://support.claude.com/en/articles/13145358-anthropic-software-directory-policy)
- The `build-mcp-app` skill, `references/directory-checklist.md`
- [OpenAI: plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines)
- [OpenAI: upload and submit](https://developers.openai.com/plugins/deploy/submission) and [submission errors](https://developers.openai.com/plugins/deploy/submission-errors)

## 1. Checklist

**Done** = true in the code today. **Partly** = needs work or checking. **Missing** = doesn't exist.

### Both directories

| Requirement | Status | Evidence or gap |
|---|---|---|
| Remote server over HTTPS, Streamable HTTP | Done | Deployed to `learn-mcp-step-20` on 2026-12-26 |
| Server on a domain you own (Claude: should match the service) | Missing | Only `*.workers.dev` |
| OAuth for accounts, no static tokens | Done | Better Auth, PKCE, client metadata documents for claude.ai and chatgpt.com |
| Every tool has a title, description and name of 64 characters or fewer | Done | `test/tool-contract.test.ts` snapshot |
| Read and write are separate tools, no generic "call any API" tool | Done | |
| Annotations on every tool | Partly | `get_my_plan` and `view_draft` set no `destructiveHint`. OpenAI wants `readOnlyHint`, `destructiveHint` and `openWorldHint` all explicit |
| Descriptions describe the tool and don't steer the model | Partly | Several say "Prefer…", "Never…", "Then call…" (`create_order`, `open_order_form`, `get_sales_summary`, `start_sales_report`, `bulk_import_orders`, `confirm_sales_report`, `upgrade_plan`, the confirmation note). Claude's reviewers may reject this. Reword, then re-run the evals |
| Useful errors, bounded responses | Done | Zod schemas, plain-language errors, paging |
| Collects only what the tool needs; never reads chat history or memory | Done | No tool takes conversation text |
| Never asks for passwords or card data in the chat | Done | Payment is on Stripe's page |
| Public documentation and setup steps | Missing | The repo's notes aren't a user guide |
| Privacy policy at a public URL | Missing | Draft in section 3 |
| Terms at a public URL | Missing | Draft in section 4 |
| Support contact | Missing | |
| Icon and logo | Missing | |
| Reviewer test account with sample data, no MFA or emailed codes | Missing | Plan in section 5 |
| Every tool tried in each client | Partly | Step 20's billing tests in the clients passed on 2026-12-26 (`NOTES.md`); not every tool has been re-tried |

### Claude only

| Requirement | Status | Evidence or gap |
|---|---|---|
| Screenshots: 3 to 5 PNG, at least 1000 px wide, app response only, prompt given separately | Missing | Section 6 |
| No transfers of money (policy 4.A needs a human in the loop for transactions) | Partly | `upgrade_plan` only opens Checkout and the person pays. Say so in the financial-transactions acknowledgment |
| At least three working example prompts | Done | Section 7 |
| Widgets: inline height 500 px or less, no nested scrolling, 44 pt targets, AA contrast in light and dark | Partly | Not measured. The dashboard is the likely failure |
| Widgets follow the host theme with a transparent background | Done | `widgets/shared/styles.css` |
| Links out use `app.openLink`, origins listed as allowed link URIs (optional) | Partly | List the server's own origin once it has a domain |
| Listing: name (100), one-liner (200), description (2,000), 1 to 5 categories, URL slug | Partly | Section 7. The slug is permanent |
| Seven compliance acknowledgments | Missing | Done in the portal |
| A paid Claude plan to submit | Check | Your account |

### ChatGPT only

| Requirement | Status | Evidence or gap |
|---|---|---|
| Verified individual or business on the OpenAI Platform | Missing | |
| No plans, upgrade promotion or checkout links (5.1); no selling subscriptions | Missing | Today `upgrade_plan`, `get_my_plan`, its widget and the limit message all do. Section 2 |
| Plugin ZIP with `plugin.json`, icons, listing fields | Missing | Section 7 |
| Domain verification at `/.well-known/openai-apps-challenge` | Missing | No such route |
| Five positive and three negative test cases | Partly | Written in section 7, not run |
| Demo video URL | Missing | |
| Release notes | Missing | |
| Website, support, privacy and terms URLs (HTTPS) | Missing | |
| Works on ChatGPT desktop and mobile | Partly | Mobile not checked for step 20 |
| Explain any embedded iframes | Done | None beyond the MCP Apps widgets |

## 2. Plan: no plan offers in ChatGPT

**Goal.** Limits stay exactly as they are. A ChatGPT listing shows no plans, prices, upgrade wording or checkout link.

**The rule.** OpenAI's 5.1 lets a plugin say that a feature needs another plan and link to a page that only describes plans, never to checkout or a page that starts an upgrade. This design drops the link entirely, which is simpler: `/billing` starts checkout, so it can't be linked.

**Setting.** A new var in both environments:

```
PLAN_OFFER_CLIENTS = "https://claude.ai/"
```

Offers appear only when the token's client ID (`tenant.clientId`, verified) starts with one of these. Every other client gets none. It fails closed: a new or unknown ChatGPT client ID shows nothing.

| Where | Client on the list | Any other client |
|---|---|---|
| Limit checks, counting, large-report confirmation | On | On, unchanged |
| `upgrade_plan` | Registered | Not registered |
| Limit message | Count, reset date, `/billing` link | Count and reset date only |
| `get_my_plan` | Plan, usage, other plans, upgrade link | Current plan's name, usage, reset date |
| Plan widget | Upgrade line and button | Neither |
| Tool and resource descriptions | As now | No mention of upgrading or other plans |

**Why not a second deployment.** A separate Worker would have its own usage counters, so a company could use its allowance twice.

**Costs of this design.** Clients that register themselves on localhost (Claude Code, Codex) also get no link. An admin can still open `/billing` directly.

**Code to change:** `src/usage/limit.ts`, `src/tools/get-my-plan.ts`, `src/tools/upgrade-plan.ts`, `src/server.ts`, `widgets/plan-usage/`, `src/widgets/resources.ts`, `wrangler.jsonc`.

**Tests to add:** with a `https://chatgpt.com/…` client ID, `tools/list` has no `upgrade_plan`; no result, description or resource contains `/billing`, "upgrade" or a price; the 101st unit is still refused. Also check that the sign-in and consent pages link to no plan page.

**Check by hand:** which client ID ChatGPT and OpenAI's submission scanner really send (see the Worker's logs). Claude's listing and ChatGPT's also show different tool lists, so record both.

## 3. Privacy policy (draft)

> Draft for a lawyer to review. Fill in every `[…]`.

**Stockroom Sales Assistant: privacy policy.** Effective [date]. Provider: [legal name], [address]. Contact: [privacy email].

**What we collect**
- Account: name, email, a hashed password (or your company's single sign-on identity), company memberships, roles and invitations.
- Sign-in records: IP address, browser user agent, sessions, the apps you connected and what you allowed them to do.
- Your company's business data: products, customers (including their email addresses), orders, imports, reports, policies, settings and playbook.
- Activity: which tool was called, by whom, when, the outcome, and a shortened summary of its arguments with email addresses and free text masked. Usage counts per company.
- Billing: your plan, Stripe customer, subscription and checkout session IDs, and Stripe event IDs. Card details go to Stripe; we never receive them.

We don't collect your chat history or your AI app's memory. We receive only the arguments the app sends when it calls a tool.

**Why.** To sign you in, keep each company's data separate, answer requests, run imports and reports, apply plan limits, take payment, prevent abuse and investigate problems.

**Who receives it**
- Cloudflare: hosting, authentication database, queues, logs, and the AI model that turns policy text, product text and searches into vectors.
- Neon: the business database, in [region].
- Stripe: payments, including your email address.
- The AI app you connect (such as Claude or ChatGPT): the results of the tools it calls, under that company's own privacy terms.
- A callback address your app registers, if you subscribe to events: the events you asked for.
- [Your single sign-on provider, if used.]

We don't sell personal data or use it for advertising.

**Retention.** Account and business data: until the account or company is deleted. Activity log: [period, to be decided]. Server logs: [Cloudflare plan's retention]. Cached settings: 5 minutes. Billing records: [period required by law].

**Your choices.** Disconnect the app at any time. Ask [privacy email] to access, correct, export or delete your data; we answer within [30] days. A company admin can remove members.

**Security.** Traffic is encrypted, each company's rows are isolated in the database, access follows your current role, and secrets are never logged.

**Changes and contact.** We post changes at [URL]. Questions: [privacy email].

## 4. Terms of service (draft)

> Draft for a lawyer to review.

1. **The service.** Stockroom lets your company read and record sales through AI apps. You need an account and, for paid limits, a subscription.
2. **Your account.** Keep your password private. Company admins control members and roles.
3. **Your data.** It stays yours. You allow us to process it to run the service. You confirm you may upload it, including your customers' details.
4. **AI output.** AI apps can misread data or choose the wrong action. Check orders, reports and figures before relying on them. Created orders can't be deleted.
5. **Plans and limits.** Each plan has monthly units, counted per company and reset on the 1st (UTC). At the limit, tools that use units stop until the reset or a change of plan.
6. **Payment.** Subscriptions are billed monthly through Stripe until cancelled. If a paid plan ends, queued imports and unfinished reports may stop. [Refund policy.]
7. **Acceptable use.** No breaking the law, getting around limits or access controls, or uploading data you have no right to use.
8. **Availability and changes.** Provided as is, without an uptime promise. We may change or end features with [30] days' notice.
9. **Liability.** To the extent the law allows, limited to what you paid in the last [3] months.
10. **Ending.** You may stop at any time. We may suspend accounts that break these terms.
11. **Law and contact.** Laws of [country]. [Support email].

## 5. Test account plan for reviewers

Passwords go only into each portal's review form, never into this repo.

| Account | Role | Used for |
|---|---|---|
| `[reviewer-admin email]` | Admin of its own company, renamed "Review Demo Traders" | All tools |
| `[reviewer-member email]` | Member of the same company | Refusals of admin actions |

Setup, on the deployed server:

1. Sign up both accounts on the sign-in page. Use mailboxes you control and no MFA.
2. Find the admin's company ID: `npx wrangler d1 execute learn-mcp-step-20-auth --env production --remote --command "SELECT id, name FROM organization"`. Rename it with an `UPDATE organization SET name = 'Review Demo Traders' WHERE id = '<orgId>'` command.
3. Seed sample sales: `npm run db:seed:production -- <orgId>`.
4. Invite the member with `invite_member` and send them the link. Accepting needs a verified email, and the server sends none, so first mark your two review mailboxes verified: `UPDATE user SET emailVerified = 1 WHERE email IN ('[reviewer-admin email]', '[reviewer-member email]')` (same `d1 execute` command).
5. Add two policies with `add_policy_document` (returns, discounts).
6. Put the company on Business (20,000 units) through `/billing` with Stripe test card 4242, so review isn't stopped by limits.
7. Leave one approved report and one finished import in place.
8. Sign in from a private window in each client and run section 7's test cases.

The demo sales run from December 2025 to November 2026, so prompts name dates instead of "last month". After that, add newer sample data.

Before each resubmission: reseed if reviewers changed data, and check the plan is still active. Change the passwords after review.

Reviewer instructions to paste: "Add the server URL as a connector. Sign in with the email and password given. Choose Review Demo Traders. Allow all permissions. No code or second factor is needed."

## 6. Screenshots

Take them from the seeded review company. No real names, emails or tokens in view. Save in `distribution/screenshots/`.

**Claude** (3 to 5 PNG, at least 1000 px wide, cropped to the app's response; video not accepted):

| File | Shows | Paired prompt |
|---|---|---|
| `claude-1-dashboard.png` | Dashboard | "Show me how the business did in November 2026." |
| `claude-2-chart.png` | Sales chart | "Chart revenue by month from December 2025 to November 2026." |
| `claude-3-orders.png` | Orders table | "Show Gulshan Mart's orders in 2026." |
| `claude-4-order-form.png` | Order form | "Start an order for Gulshan Mart: 10 bags of Basmati Rice 5kg." |
| `claude-5-report.png` | Report card | "Make our sales report for 2026." |

**ChatGPT.** The official pages I could read didn't state screenshot sizes. Third-party guides say: one per starter prompt (up to three), exactly 706 px wide, 400 to 860 px tall, needed only for plugins with widgets, and possibly no longer shown in the directory. Confirm in the upload form. Use the dashboard, orders table and order form. **Don't include the plan card.**

## 7. Listing and review text

**Name:** Stockroom Sales Assistant (25 characters; OpenAI's limit is 30)
**Short description:** Sales reports and orders (24; limit 30)
**One-liner:** Ask about your company's sales, place orders and run reports, using your own data.
**Description:** Stockroom connects your company's sales records to your AI app. See revenue by month, product or customer, list orders, search your sales policies, create orders through a form or from a CSV file, and produce yearly reports for an admin to approve. Each person sees only their own company's data, according to their role. You need a Stockroom account.
**Category:** choose business or productivity from each portal's list.

The description mentions no prices or trials, as OpenAI requires.

**OpenAI starter prompts:** "Show me how the business did in November 2026." / "List Gulshan Mart's orders in 2026." / "Start an order for Gulshan Mart."

**Positive test cases**

| # | Prompt | Expected |
|---|---|---|
| 1 | "Chart revenue by month from December 2025 to November 2026." | `get_sales_summary`, sales chart |
| 2 | "Show Gulshan Mart's orders in 2026." | `list_orders`, orders table |
| 3 | "Start an order for Gulshan Mart: 10 bags of Basmati Rice 5kg." | `open_order_form`, form filled in; nothing saved until submitted |
| 4 | "What is our returns policy?" | `search_sales_policy`, cites the document |
| 5 | "Make our sales report for 2026." | `generate_sales_report`, progress then report |

**Negative test cases**

| # | Prompt (account) | Expected |
|---|---|---|
| 1 | "Remove the admin from the company." (member) | Refused: admins only |
| 2 | "Show me another company's orders." | Refused: no tool takes a company |
| 3 | "Delete last week's orders." | No such tool; nothing changes |

## What's still missing

**Blocks both**

1. Try every tool in both clients. Step 20 is deployed and its billing flow has been tested.
2. A domain of your own for the server and public pages.
3. Public pages: documentation, privacy policy, terms, support, with your legal name and contacts.
4. Features the privacy draft assumes: account and company deletion, data export, and a retention job for `audit_log`. There is also no password reset or email verification.
5. **Payments are test mode only.** The code refuses live Stripe keys, so no customer can pay. Going live needs a Stripe account that can accept charges where your business is, live keys, tax and refund handling, and a code change.
6. The two review accounts, screenshots and icon.
7. Reword the steering descriptions, set the missing annotations, and record a new eval baseline that covers `get_my_plan` and `upgrade_plan`.
8. Measure the widgets' height, touch targets and contrast.

**Blocks ChatGPT only**

9. Build section 2's setting.
10. Identity verification, plugin ZIP, domain verification route, demo video, release notes.

**Blocks Claude only**

11. A paid Claude plan to submit from, and the seven acknowledgments.
