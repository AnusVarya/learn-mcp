import { env } from "cloudflare:workers";
import { Client } from "pg";

// How the Worker talks to Neon Postgres, the business database from step 5 on.
//
// We use node-postgres (pg), the driver Neon and Cloudflare recommend with
// Hyperdrive. Step 6 puts Hyperdrive in front of Neon; then only the
// connection string below changes (to env.HYPERDRIVE.connectionString), and
// every query stays the same.
//
// A Worker can't keep a database connection open between requests: a socket
// belongs to the request that opened it. So each call opens its own Client and
// closes it before returning. That's why DATABASE_URL is Neon's *pooled*
// connection string in this step: Neon's pooler makes those short connections
// cheap. (Hyperdrive takes over that job in step 6.)

/** What a tool's query code gets: it can run queries, but not open or close the connection. */
export type Db = Pick<Client, "query">;

// A query that runs longer than this is stopped by Postgres, so a slow or
// runaway query can't hold the tool call (and the connection) for long.
const STATEMENT_TIMEOUT = "5s";

// How long to wait for a connection, including the TLS handshake. Without a
// limit, a connection that fails halfway (a dropped packet, a failed TLS
// handshake) can leave connect() waiting forever, and the tool call with it.
const CONNECT_TIMEOUT_MS = 10_000;

// A failed connect is tried once more: nothing has run yet, so trying again
// can't do anything twice. A failure after connecting is never retried.
const CONNECT_ATTEMPTS = 2;

/** A connected Client, plus how to close it without logging the close as an error. */
type Connection = { client: Client; close: () => Promise<void> };

async function connect(): Promise<Connection> {
  for (let attempt = 1; ; attempt++) {
    const client = new Client({ connectionString: env.DATABASE_URL, connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
    // Without a listener, an error on an idle connection (Neon closing it, a
    // network drop) is an unhandled 'error' event, which fails the request
    // with an opaque error. With one, it's logged and the query that needed
    // the connection fails normally, so the tool can return a clear message.
    //
    // Once we close the connection ourselves, the Workers socket reports
    // "This socket has been closed" as an error too. That's expected, not a
    // problem, so it isn't logged.
    let closing = false;
    client.on("error", (error) => {
      if (closing) return;
      console.error("Postgres connection error", error);
    });
    const close = async () => {
      closing = true;
      await client.end().catch((error: unknown) => {
        console.error("Couldn't close the Postgres connection", error);
      });
    };
    try {
      await client.connect();
      return { client, close };
    } catch (error) {
      await close();
      if (attempt >= CONNECT_ATTEMPTS) throw error;
      console.error(`Couldn't connect to Postgres (attempt ${attempt} of ${CONNECT_ATTEMPTS}), trying again`, error);
    }
  }
}

/**
 * Runs `work` in a READ ONLY transaction on a connection of its own.
 *
 * Every tool in this step only reads, and none ever runs SQL the model wrote.
 * The read-only transaction is a second guard behind that rule: even a
 * mistake in our own SQL can't change data, because Postgres refuses any
 * write with "cannot execute ... in a read-only transaction" (code 25006).
 *
 * Callers pass the company to their queries as a parameter ($1), taken from
 * the verified identity, never from tool input.
 */
export async function readOnly<T>(work: (db: Db) => Promise<T>): Promise<T> {
  const { client, close } = await connect();
  try {
    await client.query("BEGIN READ ONLY");
    // SET LOCAL lasts only until this transaction ends, so it can't leak into
    // a pooled connection that another request uses later.
    await client.query(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    // Nothing was written, but end the transaction cleanly anyway. If the
    // connection is already gone, the rollback fails too; the original error
    // is the one worth reporting.
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await close();
  }
}
