import { env } from "cloudflare:workers";
import { Client } from "pg";
import type { TenantContext as RequestTenant } from "../tenant/context";
import { logSafely } from "./safe-error";
import { inSpan } from "../observability/spans";

// How the Worker talks to Neon Postgres, the business database from step 5 on.
//
// From step 6 every connection goes through Cloudflare Hyperdrive (the
// HYPERDRIVE binding in wrangler.jsonc), logged in as stockroom_app, the
// connector role from db/migrations/0006. The Worker holds no connection
// string of its own: env.HYPERDRIVE.connectionString points at Hyperdrive,
// which keeps the real one, with the password, in its config.
//
// What pooling changes. A Worker can't keep a database connection open
// between requests (a socket belongs to the request that opened it), so each
// call still opens its own Client and closes it before returning. Without a
// pool, each of those would be a new Postgres connection: a TCP and TLS
// handshake and a login, several round trips to Neon's region, and one more
// of Neon's limited connections. Hyperdrive keeps warm connections to Neon
// near the database and lends one to each transaction, so opening a Client
// here is quick and Neon sees only a few long-lived connections however many
// tool calls run at once.
//
// The catch: a pooled connection is lent per transaction, and the next
// request may get the same one. So anything we set must last only for our own
// transaction: SET LOCAL and set_config(..., true), never SET. Hyperdrive's
// query caching is off for this database (see wrangler.jsonc), because a
// cached answer could be handed to a different company.
//
// We use node-postgres (pg), which Cloudflare recommends with Hyperdrive.

/** What a tool's query code gets: it can run queries, but not open or close the connection. */
export type Db = Pick<Client, "query">;

// A query that runs longer than this is stopped by Postgres, so a slow or
// runaway query can't hold the tool call (and the connection) for long.
const STATEMENT_TIMEOUT = "5s";

// How long to wait for a connection. Neon suspends an idle branch's compute,
// and the first connection after that waits while it starts (book lesson
// 19.17), so allow for that, but not forever: without a limit, a connection
// that fails halfway (a dropped packet, a failed handshake) can leave
// connect() waiting forever, and the tool call with it.
const CONNECT_TIMEOUT_MS = 10_000;

// A failed connect is tried once more: nothing has run yet, so trying again
// can't do anything twice. A failure after connecting is never retried.
const CONNECT_ATTEMPTS = 2;

/** A connected Client, plus how to close it without logging the close as an error. */
type Connection = { client: Client; close: () => Promise<void> };

async function connect(): Promise<Connection> {
  const connectionString = env.HYPERDRIVE.connectionString;
  for (let attempt = 1; ; attempt++) {
    const client = new Client({ connectionString, connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
    // Without a listener, an error on an idle connection (Hyperdrive or Neon
    // closing it, a network drop) is an unhandled 'error' event, which fails
    // the request with an opaque error. With one, it's logged and the query that needed
    // the connection fails normally, so the tool can return a clear message.
    //
    // Once we close the connection ourselves, the Workers socket reports
    // "This socket has been closed" as an error too. That's expected, not a
    // problem, so it isn't logged.
    let closing = false;
    client.on("error", (error) => {
      if (closing) return;
      logSafely("Postgres connection error", error);
    });
    const close = async () => {
      closing = true;
      await client.end().catch((error: unknown) => {
        logSafely("Couldn't close the Postgres connection", error);
      });
    };
    try {
      await client.connect();
      return { client, close };
    } catch (error) {
      await close();
      if (attempt >= CONNECT_ATTEMPTS) throw error;
      logSafely(`Couldn't connect to Postgres (attempt ${attempt} of ${CONNECT_ATTEMPTS}), trying again`, error);
    }
  }
}

/** Who a transaction acts for: the company from the request's tenant context. */
export type TenantContext = Pick<RequestTenant, "orgId">;

/**
 * The only way the Worker runs queries (book lesson 19.9). It opens a
 * transaction on a connection of its own, sets the company for that
 * transaction only, runs `work`, and commits; if `work` throws, everything is
 * rolled back.
 *
 * The company is set with set_config('app.tenant_id', $1, true):
 *   - as a parameter ($1), never pasted into the SQL;
 *   - with `true` (local to this transaction), so it ends with the commit and
 *     can't be left on a pooled connection that Hyperdrive lends to another
 *     company's request next (SET without LOCAL would be);
 *   - from ctx.orgId, which tools take from the tenant context, never from
 *     tool input.
 * Row-level security then shows the queries only this
 * company's rows. A query run any other way has no company set and sees
 * nothing.
 *
 * Reads run in a READ ONLY transaction, a second guard behind "this tool
 * doesn't write": Postgres refuses any write in it (code 25006). Pass
 * { write: true } only for a tool that must write .
 */
export async function forTenant<T>(
  ctx: TenantContext,
  work: (db: Db) => Promise<T>,
  options: { write?: boolean } = {},
): Promise<T> {
  // An empty company would match no rows anyway, but say so loudly: it means
  // a caller passed something other than a verified tenant context.
  if (typeof ctx.orgId !== "string" || ctx.orgId.length === 0) {
    throw new Error("forTenant needs the company from the verified token.");
  }
  // One line per transaction, for Workers Logs. The company's ID only: never a
  // row, a query's values or an error's detail (lesson 19.10).
  console.log({ event: "db.transaction", orgId: ctx.orgId, write: options.write === true });
  // Step 17: a span for the whole transaction, connection included, so a
  // slow or failing database shows in the trace of the call that waited for it.
  return inSpan(
    "db.transaction",
    { "db.system.name": "postgresql", "db.transaction.write": options.write === true, "tenant.org_id": ctx.orgId },
    () => transaction(ctx, work, options),
  );
}

async function transaction<T>(ctx: TenantContext, work: (db: Db) => Promise<T>, options: { write?: boolean }): Promise<T> {
  const { client, close } = await connect();
  try {
    await client.query(options.write ? "BEGIN" : "BEGIN READ ONLY");
    // The company and the statement timeout, both local to this transaction
    // (set_config's `true` is SET LOCAL), in one round trip to the database.
    await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('statement_timeout', $2, true)", [
      ctx.orgId,
      STATEMENT_TIMEOUT,
    ]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    // Undo everything this transaction did. If the connection is already
    // gone, the rollback fails too, and Postgres undoes it anyway when the
    // connection closes; the original error is the one worth reporting.
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await close();
  }
}

/**
 * Which company a Stripe ID was recorded for, or null. The only read made with
 * no company set, for Stripe's webhook, which has no signed-in user. It names
 * one Checkout session or subscription for its own transaction, so the
 * stripe_lookup policy (migration 0007) shows that row and no other, and it
 * returns the company only. Call forTenant for everything after this.
 */
export async function companyForStripeId(kind: "session" | "subscription", id: string): Promise<string | null> {
  if (id.length === 0) return null;
  const lookup =
    kind === "session"
      ? { setting: "app.stripe_session_id", sql: "SELECT org_id FROM public.checkout_sessions WHERE session_id = $1" }
      : { setting: "app.stripe_subscription_id", sql: "SELECT org_id FROM public.checkout_sessions WHERE subscription_id = $1" };
  const { client, close } = await connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SELECT set_config($1, $2, true), set_config('statement_timeout', $3, true)", [
      lookup.setting,
      id,
      STATEMENT_TIMEOUT,
    ]);
    const { rows } = await client.query<{ org_id: string }>(lookup.sql, [id]);
    await client.query("COMMIT");
    return rows[0]?.org_id ?? null;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await close();
  }
}
