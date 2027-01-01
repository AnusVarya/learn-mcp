# Stockroom Inventory: threat model

Written 2026-12-31 for `learn-mcp-step-21`. Tests are in `test/` and run with `npm test`. They ran against a temporary local Postgres, not Neon, and no deployed server has been attacked or probed yet.

## What is protected

| Asset | Where |
| --- | --- |
| Each company's products, stock, suppliers, prices and purchase orders | Neon, under forced row-level security |
| Users, companies, roles, invitations, OAuth clients and tokens | D1 |
| Plans and Stripe IDs | Neon (`company_billing`, `checkout_sessions`, `stripe_events`) |
| Secrets (sign-in, confirmation, Stripe, database password) | Wrangler secrets, Hyperdrive, git-ignored files |
| Audit trail | Neon `audit_log`, Workers Logs |

## Who might attack

A stranger on the internet (anyone can sign up); text typed into a name or note that the model later reads; a look-alike OAuth app; someone holding a stolen token; a staff member or former member acting beyond their role; an admin of another company; anyone who can send requests to the Stripe webhook or the billing page.

## Where they get in

`/mcp`, tool arguments, text inside tool results, `/api/auth/*`, the sign-in, consent, invitation and `/billing` pages, `/billing/*`, `/stripe/webhook`, the four widgets, and the build machine and CI.

## Risks and the tests for them

| # | Risk | What stops it | Tests |
| --- | --- | --- | --- |
| R1 | Instructions planted in a supplier, product or order note run a tool | Text results mark typed text as data it cannot close. Destructive actions need a typed, sealed, single-use confirmation | `security.test.ts`, `confirmations.test.ts` |
| R2 | The model or a user sets a price or total | Order lines take a SKU and quantity only; prices are read from the supplier's records. A live Stripe key is ignored | `security.test.ts` |
| R3 | One company reads or changes another's data | Company only from the token; forced row-level security; strict inputs; keys and object names carry the company | `isolation.test.ts`, `tenancy.test.ts`, `hardening.test.ts`, `input-schemas.test.ts`, `tenant-keys.test.ts`, `user-state.test.ts` |
| R4 | A token that is not ours is accepted or passed on | Signature, issuer, audience, expiry and app checked on each request; the raw token is not kept | `token-checks.test.ts`, `auth.test.ts`, `no-token-passthrough.test.ts`, `request-auth.test.ts` |
| R5 | Staff do manager actions, or a removed member keeps access | Scopes per tool; role and membership re-read from D1 on each request | `roles.test.ts`, `tool-scopes.test.ts`, `token-checks.test.ts`, `company-members.test.ts` |
| R6 | A look-alike app phishes consent | Self-registered apps may only redirect to this computer; the consent page shows where the code goes | `registration.test.ts`, `client-metadata-fetch.test.ts` |
| R7 | Flooding or password guessing | Limits per person on `/mcp` and on writes, per address on sign-in; bounded inputs | `rate-limit.test.ts`, `rate-limits.test.ts`, `input-schemas.test.ts` |
| R8 | A screen runs injected code, or a button speaks injected words as the user | No HTML or code sinks in widgets; button messages carry numbers and SKUs only | `security.test.ts`, `screens.test.ts` |
| R9 | Nobody can tell what happened | One audit row and one log line per tool call; refusals logged | `audit-log.test.ts`, `observability.test.ts` |
| R10 | Another website or a frame drives the billing page | Same-origin JSON requests only, admin re-checked, no framing, nonce-only scripts | `billing.test.ts`, `security.test.ts` |
| R11 | A forged, repeated or late Stripe event changes a plan | Signature checked; company found from the session this server recorded; each event once; older ones ignored | `billing.test.ts` |
| R12 | A company goes past its plan | The server counts units in one object per company before each call | `usage.test.ts`, `billing.test.ts` |
| R13 | Retries or two people at once double an order or take stock that is not there | Request keys, row locks, stock never below zero | `inventory.test.ts` |
| R15 | Background reminder runs reach another company, or go on for someone who left | Run ID and parameters must name the same company; row-level security; membership re-read before each write | `reminders.test.ts`, `isolation.test.ts` |
| R14 | Secrets or personal data end up in git or logs | Scan of committed files; redacted errors; arguments never logged | `secrets.test.ts`, `observability.test.ts`, `audit-log.test.ts` |

## Open risks

Not fixed. Decide on each before a real client.

1. **Writes without confirmation.** `record_stock_movement`, `record_stock_count` (changes of 10 units or fewer), `create_purchase_order` and `receive_purchase_order` run without a typed word, so planted text could persuade a model to call them as the signed-in user. They are audited. A draft order can be cancelled; a wrong delivery needs a stock correction.
2. **Clients without forms.** The two-step confirmation relies on the model passing on what the user typed. A model that obeyed planted text could type the word itself.
3. **Structured results are not marked.** Names and notes also appear unmarked in `structuredContent`, which some apps may show the model.
4. **No email verification.** Anyone can sign up with any address and get a free company, so free-plan limits can be multiplied. Only the per-address sign-in limit slows this.
5. **Self-approval.** A manager may approve their own order. It is logged and shown on the card.
6. **The audit row is written after the reply.** If Neon is down at that moment it is lost; the log line remains.

## If something goes wrong

1. Another company's data seen: turn off the Worker's address (Cloudflare dashboard, Settings, Domains) or roll back, keep the logs, then tell the affected companies.
2. A secret leaked: set a new one with `npx wrangler secret put <NAME> --env <environment>`. A new `BETTER_AUTH_SECRET` signs everyone out and needs the stored signing key in D1 (`jwks` table) cleared. For the database, run `db:connector-password` and update the Hyperdrive config. For Stripe, roll the key in its dashboard.
3. A stolen token: remove the member (`remove_member`). Access stops on the next request.
