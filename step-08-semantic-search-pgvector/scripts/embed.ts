import { readFile } from "node:fs/promises";
import { Client } from "pg";
import * as z from "zod";
import { embeddingsSetting, testEmbedder } from "../src/search/embeddings.ts";
import { isDatabaseBinding, MIGRATION_URL_VARIABLES, SHARED_DATABASE } from "../src/tenant/databases.ts";
import { describeTarget } from "./migrations.ts";
import { embedProductDescriptions, loadCompanyPolicies, type PolicyFile } from "./policy-loader.ts";
import { setTenant } from "./seed-demo.ts";
import { workersAiRestEmbedder } from "./workers-ai.ts";

// npm run embed -- <org ID> <policy folder>
//
// Loads one company's sales policies from policies/<policy folder>/, one
// passage per rule, embedded with bge-m3 on Workers AI, and embeds its
// product descriptions. Run it again after changing a policy, or after the
// model changes: it replaces that company's file-loaded documents.
//
//   npm run embed -- <org ID> indus-wholesale
//   npm run embed -- <org ID> margalla-mart
//
// Find a company's org ID as for npm run db:seed (scripts/seed.ts). Seed the
// company first, so it has products to describe.
//
// Which database: the company's own, as the tenant router would choose it.
// The script reads the company's row in the `tenants` catalog in the shared
// database (MIGRATE_DATABASE_URL), and loads into that database's owner
// connection string from .env (src/tenant/databases.ts). So place a
// dedicated company (npm run tenant:place) before embedding its policies.
//
// The embedder (.env, git-ignored):
//   WORKERS_AI_ACCOUNT_ID, WORKERS_AI_API_TOKEN   bge-m3 on Workers AI (default)
//   EMBEDDINGS=test                               the offline test embedder
// Search only compares embeddings from the model the Worker uses, so load
// with bge-m3 for `npm run dev` and the deployed server.
//
// Which documents count is decided in the folder's manifest.json, by the
// person who owns the policies, not by the model: a document marked
// "counts": false is listed in the report and never loaded.

const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;
const FOLDER = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const Manifest = z.object({
  company: z.string().min(1),
  documents: z
    .array(
      z.object({
        file: z.string().regex(/^[a-z0-9-]+\.md$/, "a file name such as discounts.md"),
        documentId: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).max(64),
        counts: z.boolean(),
        why: z.string().optional(),
      }),
    )
    .min(1),
});

const [orgId, folder] = process.argv.slice(2);
if (!orgId || !ORG_ID.test(orgId) || !folder || !FOLDER.test(folder)) {
  console.error("Usage: npm run embed -- <org ID> <policy folder>, for example: npm run embed -- <org ID> indus-wholesale");
  process.exit(1);
}

const embedder =
  embeddingsSetting(process.env.EMBEDDINGS) === "test"
    ? testEmbedder
    : workersAiRestEmbedder(process.env.WORKERS_AI_ACCOUNT_ID, process.env.WORKERS_AI_API_TOKEN);

const folderUrl = new URL(`../policies/${folder}/`, import.meta.url);
const manifest = Manifest.parse(JSON.parse(await readFile(new URL("manifest.json", folderUrl), "utf8")));
const counting = manifest.documents.filter((d) => d.counts);
const files: PolicyFile[] = await Promise.all(
  counting.map(async (d) => ({
    documentId: d.documentId,
    source: `policies/${folder}/${d.file}`,
    text: await readFile(new URL(d.file, folderUrl), "utf8"),
  })),
);

/** Runs `work` as the owner on one database, in one transaction, committed only if it all succeeds. */
async function inTransaction<T>(connectionString: string, work: (db: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString });
  client.on("error", (error) => console.error(`Postgres connection error: ${error.message}`));
  await client.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

try {
  // 1. Where this company's data lives: its tenants row, as the router reads it.
  const sharedUrl = process.env[MIGRATION_URL_VARIABLES[SHARED_DATABASE]];
  if (!sharedUrl) throw new Error(`Set ${MIGRATION_URL_VARIABLES[SHARED_DATABASE]} in .env.`);
  const binding = await inTransaction(sharedUrl, async (db) => {
    await setTenant(db, orgId);
    const { rows } = await db.query<{ database_binding: string }>(
      "SELECT database_binding FROM public.tenants WHERE org_id = $1",
      [orgId],
    );
    return rows[0]?.database_binding ?? SHARED_DATABASE;
  });
  if (!isDatabaseBinding(binding)) throw new Error(`The tenants row names an unknown database: ${binding}.`);
  const variable = MIGRATION_URL_VARIABLES[binding];
  const connectionString = process.env[variable];
  if (!connectionString) throw new Error(`'${orgId}' lives in ${binding}: set ${variable} in .env.`);

  console.log(`Embedding ${manifest.company}'s policies for '${orgId}' with ${embedder.model}`);
  console.log(`into ${binding} on ${describeTarget(connectionString)}`);
  for (const d of manifest.documents.filter((doc) => !doc.counts)) {
    console.log(`  not loaded (the policy owner says it doesn't count): ${d.file}${d.why ? `: ${d.why}` : ""}`);
  }

  // 2. Everything for the company in one transaction: all or nothing.
  const { report, products } = await inTransaction(connectionString, async (db) => {
    await setTenant(db, orgId);
    const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM products WHERE org_id = $1", [orgId]);
    if ((rows[0]?.n ?? 0) === 0) {
      throw new Error(`'${orgId}' has no products in ${binding}. Seed it first: npm run db:seed -- ${orgId} ${binding}`);
    }
    const report = await loadCompanyPolicies(db, orgId, files, embedder);
    const products = await embedProductDescriptions(db, orgId, embedder);
    return { report, products };
  });

  console.table(report.documents);
  if (report.removed.length > 0) console.log(`Removed (no longer in the manifest): ${report.removed.join(", ")}`);
  console.log(`Product descriptions embedded: ${products}${products === 0 ? " (all already up to date)" : ""}`);
  console.log("Done.");
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
