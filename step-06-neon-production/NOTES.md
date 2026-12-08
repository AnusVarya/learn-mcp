# Step 6 notes

**Live /mcp URL:** https://learn-mcp-step-06.anastoufiq.workers.dev/mcp

## Row-level security: which check catches which bug

Company data is kept apart by two guards: every tool query filters on `org_id = $1`, and row-level security (migration `0008`) shows a transaction only the rows of the company `forTenant` set for it. Two kinds of test check them, and each catches bugs the other can't. `test/planted-bugs.test.ts` plants each bug in a transaction that is rolled back and proves the right check sees it.

| Planted bug | Data matrix (`test/data-matrix.test.ts`) | Query check (`test/query-check.test.ts`) |
| --- | --- | --- |
| 1. A policy whose `WITH CHECK` is `true` | **Caught**, by the write check: acting as A, an order for B goes through. The read checks all still pass, because `USING` still hides B's rows. | Not caught: it only reads. |
| 2. A query run outside `forTenant` | **Caught**: with no company set, the policy fails closed, so A sees none of its own 175 orders and the "A sees its own rows" checks fail. | Not caught: it runs the queries with the company passed in. |
| 3. A tool query with no `org_id` in its `WHERE` clause | **Not caught**: row-level security still hides B's rows, so A gets the right answer. | **Caught**: with the policies out of the way, the query returns every company's rows and its answer differs from the one through `forTenant`. |

How each check works:

- **The data matrix** acts as company A, through the connector role, against every business table (read, read by key, write for another company, and no company set at all) and through every tool. Companies A and B hold the same sample data, and B also has a customer and an order of its own, so a leak shows up as a number that's too big or a name that shouldn't be there. It tests the database's guard as the Worker meets it.
- **The query check** runs every tool's queries for A twice: through `forTenant` (policies on) and as the owner with row-level security out of the way, so only each query's own `org_id` filter keeps it to A. The database holds other companies with the same data, so a missing filter changes the answer. It tests the code's guard on its own.

A policy with no `WITH CHECK` at all wouldn't leak: PostgreSQL then checks new rows with `USING`. The planted-bug tests show that too. `test/hardening.test.ts` also catches bug 1 another way: it reads every business table's policy from the catalog and fails unless `USING` and `WITH CHECK` are both the tenant test, and it fails if a new table with an `org_id` column has no forced policy.

### What else closes the gaps from lesson 19.10

- **Identical "not found":** `create_order` gives the same message for another company's customer as for one that doesn't exist (by name and by email). The data matrix compares the two messages.
- **No back doors for the connector:** no `SECURITY DEFINER` function, view that isn't `security_invoker`, or materialized view it can reach. New functions aren't executable by every role by default (`hardening.test.ts`).
- **No `TRUNCATE`:** neither the owner nor the connector role may truncate a business table, since `TRUNCATE` skips the policies. A superuser still could; Neon's owner role isn't one.
- **No rows in logs or errors:** database errors are logged by code, table and constraint only (`src/db/safe-error.ts`), never by message or detail, which can hold row values. The model's error messages never include data.
- **Cache off:** Hyperdrive's query caching is off, because a cache that can't see the company setting could hand one company another's rows (lesson 19.9).
