import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { CONNECTOR_ROLE, setConnectorPassword, withCredentials } from "./connector-role.ts";
import { describeTarget, migrate } from "./migrations.ts";

// npm test: runs the tests against a Postgres database that this run owns,
// never a mock (a mock can't catch a wrong SQL statement) and never your dev
// or step-10 branch.
//
// 1. Pick the database:
//    - TEST_DATABASE_URL set (for example a local Postgres): use it.
//    - Otherwise create a throwaway Neon branch through the Neon API, named
//      test-run-<time>, from the project's default branch, which you keep
//      empty. So every run also proves the migrations apply to a fresh
//      database. The branch expires after an hour, so Neon deletes it even if
//      this script never gets to.
// 2. Make a second database on the same branch, stockroom_enterprise, as the
//    dedicated database for the enterprise-tier tests (TENANCY.md). Migrate
//    both, twice each: the second run must find nothing to apply.
// 3. Give the connector role (stockroom_app, made by migration 0006) a
//    random password for this run only.
// 4. Run Vitest. vitest.config.ts points the Worker's HYPERDRIVE binding at
//    the database, and HYPERDRIVE_ENTERPRISE at the dedicated one, both as
//    stockroom_app, the way production connects, so the tests run with the
//    connector's real rights. Tests that must act as the owner
//    (to plant rows or check the roles) get the owner's URL separately.
// 5. Delete the Neon branch, whether the tests passed or not.
//
// Settings come from .env (git-ignored; see .env.example).

const NEON_API = "https://console.neon.tech/api/v2";

/** The dedicated (enterprise-tier) test database, made on the same branch as the shared one. */
const ENTERPRISE_DATABASE = "stockroom_enterprise";
const BRANCH_LIFETIME_MS = 60 * 60 * 1000;

type TestDatabase = {
  /** The owner role, direct: for the migrations, which keep one session, and the connector's URL. */
  directUrl: string;
  /** The owner role, pooled: for tests that plant rows or check the roles as the owner. */
  pooledUrl: string;
  /** Deletes the database afterwards, when this run created it. */
  cleanUp: () => Promise<void>;
};

async function neon<T>(apiKey: string, path: string, init: RequestInit = {}): Promise<T> {
  const method = init.method ?? "GET";
  // A GET only reads, so it's safe to repeat when the network drops it ("fetch
  // failed" from an unstable connection). Never repeat a POST or DELETE: a
  // repeated create could make a second branch.
  const attempts = method === "GET" ? 5 : 1;
  let response: Response | undefined;
  for (let attempt = 1; ; attempt++) {
    try {
      response = await fetch(`${NEON_API}${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json", "Content-Type": "application/json" },
      });
      break;
    } catch (error) {
      const cause = (error as Error & { cause?: Error }).cause?.message ?? (error as Error).message;
      if (attempt >= attempts) throw new Error(`Neon API ${method} ${path}: the network request failed (${cause}).`);
      console.log(`  Neon API ${method}: the network request failed (${cause}); retrying (${attempt} of ${attempts - 1}).`);
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
  }
  if (!response.ok) {
    throw new Error(`Neon API ${method} ${path} answered ${response.status}: ${await response.text()}`);
  }
  return (await response.json()) as T;
}

type CreatedBranch = {
  branch: { id: string; name: string };
  operations: Array<{ id: string }>;
  connection_uris?: Array<{
    connection_parameters: { database: string; role: string; password: string; host: string; pooler_host: string };
  }>;
};

async function createNeonBranch(apiKey: string, projectId: string): Promise<TestDatabase> {
  const name = `test-run-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  // RFC 3339 without milliseconds, as the Neon API expects.
  const expiresAt = new Date(Date.now() + BRANCH_LIFETIME_MS).toISOString().replace(/\.\d{3}Z$/, "Z");
  const created = await neon<CreatedBranch>(apiKey, `/projects/${projectId}/branches`, {
    method: "POST",
    // No parent_id: the branch starts from the project's default branch.
    body: JSON.stringify({ branch: { name, expires_at: expiresAt }, endpoints: [{ type: "read_write" }] }),
  });
  const branchId = created.branch.id;
  const cleanUp = async () => {
    await neon(apiKey, `/projects/${projectId}/branches/${branchId}`, { method: "DELETE" });
    console.log(`Deleted Neon branch ${name}.`);
  };

  try {
    // Creating a branch and starting its compute run in the background; wait
    // for those operations before connecting.
    for (const { id } of created.operations) {
      for (let attempt = 0; ; attempt++) {
        const { operation } = await neon<{ operation: { status: string } }>(
          apiKey,
          `/projects/${projectId}/operations/${id}`,
        );
        if (operation.status === "finished") break;
        if (["failed", "error", "cancelled"].includes(operation.status) || attempt === 60) {
          throw new Error(`Neon couldn't set up branch ${name} (operation ${id}: ${operation.status}).`);
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
    const params = created.connection_uris?.[0]?.connection_parameters;
    if (!params) throw new Error(`Neon didn't return connection details for branch ${name}.`);
    const url = (host: string) =>
      `postgresql://${encodeURIComponent(params.role)}:${encodeURIComponent(params.password)}@${host}/${params.database}?sslmode=verify-full`;
    console.log(`Created Neon branch ${name} (expires ${expiresAt}).`);
    return { directUrl: url(params.host), pooledUrl: url(params.pooler_host), cleanUp };
  } catch (error) {
    await cleanUp().catch(() => {});
    throw error;
  }
}

async function testDatabase(): Promise<TestDatabase> {
  const { TEST_DATABASE_URL, NEON_API_KEY, NEON_PROJECT_ID } = process.env;
  if (TEST_DATABASE_URL) {
    return { directUrl: TEST_DATABASE_URL, pooledUrl: TEST_DATABASE_URL, cleanUp: async () => {} };
  }
  if (NEON_API_KEY && NEON_PROJECT_ID) return createNeonBranch(NEON_API_KEY, NEON_PROJECT_ID);
  throw new Error(
    "The tests need a database of their own. In .env, set NEON_API_KEY and NEON_PROJECT_ID (a throwaway " +
      "Neon branch per run), or TEST_DATABASE_URL (for example a local Postgres). See .env.example.",
  );
}

/**
 * Sets a fresh connector password on the run's database and returns the
 * connector's connection string. Like production, it's the direct string,
 * because Hyperdrive (here, its local stand-in) does the pooling itself.
 */
async function connectorUrl(directUrl: string): Promise<string> {
  const password = randomBytes(32).toString("base64url");
  const owner = new Client({ connectionString: directUrl });
  owner.on("error", () => {});
  await owner.connect();
  try {
    await setConnectorPassword(owner, password);
  } finally {
    await owner.end().catch(() => {});
  }
  const url = new URL(withCredentials(directUrl, CONNECTOR_ROLE, password));
  // Hyperdrive's local connection makes the TLS connection to Neon itself and
  // expects sslmode=require (Neon's Hyperdrive guide); pg's verify-full is
  // for our own direct connections.
  if (url.searchParams.get("sslmode") === "verify-full") url.searchParams.set("sslmode", "require");
  return url.toString();
}

/** The same connection string, for another database on the same server (branch). */
function inDatabase(connectionString: string, name: string): string {
  const url = new URL(connectionString);
  url.pathname = `/${name}`;
  return url.toString();
}

/**
 * Creates the dedicated test database if it isn't there yet (a local Postgres
 * keeps it between runs). On Neon, a role belongs to the branch, not to one
 * database, so stockroom_app and its password from connectorUrl work in both.
 */
async function createDatabaseIfMissing(directUrl: string, name: string): Promise<void> {
  const owner = new Client({ connectionString: directUrl });
  owner.on("error", () => {});
  await owner.connect();
  try {
    const { rows } = await owner.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (rows.length === 0) {
      // CREATE DATABASE takes no parameters; the name is ours, quoted anyway.
      await owner.query(`CREATE DATABASE ${owner.escapeIdentifier(name)}`);
      console.log(`Created database ${name}.`);
    }
  } finally {
    await owner.end().catch(() => {});
  }
}

/**
 * Step 8: on a brand-new Neon branch, the first connection after migration
 * 0011 (which installs pgvector) is sometimes cut with a TLS error such as
 * "decryption failed or bad record mac" or "Connection terminated
 * unexpectedly". Every setup step here is safe to repeat (the migration
 * runner takes a lock and applies each file in its own transaction; setting a
 * password or creating a missing database twice changes nothing), so a
 * dropped connection is retried a few times, and the retry is printed.
 * Anything else still fails at once.
 */
const DROPPED_CONNECTION = /bad record mac|Connection terminated|ECONNRESET|socket hang up|EPIPE/i;

async function retryDropped<T>(what: string, work: () => Promise<T>): Promise<T> {
  const attempts = 4;
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      const message = (error as Error).message;
      if (attempt >= attempts || !DROPPED_CONNECTION.test(message)) throw error;
      console.log(`  ${what}: the connection was dropped (${message.split("\n")[0]}); retrying (${attempt + 1} of ${attempts}).`);
      await new Promise((resolve) => setTimeout(resolve, 2_000 * attempt));
    }
  }
}

async function migrateTwice(directUrl: string): Promise<void> {
  console.log(`Migrating ${describeTarget(directUrl)}`);
  const quiet = { log: (line: string) => (line.startsWith("Postgres connection error") ? undefined : console.log(line)) };
  const first = await retryDropped("migrating", () => migrate(directUrl, quiet));
  console.log(`Applied ${first.applied.length} migration(s).`);
  // A retried first run may have applied some files already; this one must apply none.
  const second = await retryDropped("checking the migrations", () => migrate(directUrl, quiet));
  if (second.applied.length > 0) throw new Error("A second migration run applied files again; it must apply none.");
}

function runVitest(database: TestDatabase, connector: string): Promise<number> {
  const enterpriseConnector = inDatabase(connector, ENTERPRISE_DATABASE);
  const vitest = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));
  const child = spawn(process.execPath, [vitest, "run", ...process.argv.slice(2)], {
    stdio: "inherit",
    env: {
      ...process.env,
      TEST_OWNER_DATABASE_URL: database.pooledUrl,
      TEST_CONNECTOR_DATABASE_URL: connector,
      TEST_ENTERPRISE_OWNER_DATABASE_URL: inDatabase(database.pooledUrl, ENTERPRISE_DATABASE),
      TEST_ENTERPRISE_CONNECTOR_DATABASE_URL: enterpriseConnector,
      // Replace your dev branch's strings from .env, so nothing in this run
      // can reach the dev branch.
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: connector,
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE: enterpriseConnector,
    },
  });
  return new Promise((resolve) => child.on("exit", (code) => resolve(code ?? 1)));
}

// Ctrl+C reaches Vitest too. Don't exit here as well: wait for Vitest to stop,
// so the finally block below still deletes the branch.
process.on("SIGINT", () => {});

let exitCode = 1;
let database: TestDatabase | undefined;
try {
  database = await testDatabase();
  console.log(`Test database: ${describeTarget(database.directUrl)}`);
  await retryDropped("creating the dedicated database", () => createDatabaseIfMissing(database!.directUrl, ENTERPRISE_DATABASE));
  // Every tenant database gets the same migrations, as db:migrate:all does.
  await migrateTwice(database.directUrl);
  await migrateTwice(inDatabase(database.directUrl, ENTERPRISE_DATABASE));
  const connector = await retryDropped("setting the connector password", () => connectorUrl(database!.directUrl));
  exitCode = await runVitest(database, connector);
} catch (error) {
  console.error((error as Error).message);
} finally {
  await database?.cleanUp().catch((error: unknown) => {
    console.error(`Couldn't delete the test branch (Neon deletes it when it expires): ${(error as Error).message}`);
  });
}
process.exit(exitCode);
