import { POLICY_SEARCH_SQL } from "../src/search/search.ts";
import { companyConnection, readOnlyAs } from "./company-connection.ts";

// npm run search:explain -- <org ID>
//
// Three things about search by meaning, measured on your own branch (book
// lesson 19.14, field guide F4 blocks 11 to 13). Nothing here changes data.
//
//   1. The plan of the company's real search, run as stockroom_app with the
//      company set, exactly as search_sales_policy runs it: does it use the
//      HNSW index (migration 0012), or measure every passage exactly?
//   2. The same search with sequential scans switched off, as the owner and
//      across all companies, to show what a plan that does use the index
//      looks like.
//   3. What the passages take: bytes per embedding and per thousand passages
//      (table and index), and the Workers AI cost of embedding a thousand.
//
// The query vector is one of the company's own stored embeddings, so no
// Workers AI call is made.

const BGE_M3_NEURONS_PER_MILLION_TOKENS = 1_075; // field guide F4
const BGE_M3_DOLLARS_PER_MILLION_TOKENS = 0.012; // Cloudflare's bge-m3 model page
const FREE_NEURONS_PER_DAY = 10_000; // Workers AI free allowance (field guide F4)
const CHARACTERS_PER_TOKEN = 4; // a rough average for English text: an estimate, not a count

const orgId = process.argv[2];
if (!orgId || !/^[A-Za-z0-9_-]{1,64}$/.test(orgId)) {
  console.error("Usage: npm run search:explain -- <org ID>");
  process.exit(1);
}

// The plan prints the query vector in full (1,024 numbers); shorten it.
const plan = (rows: Array<Record<string, string>>) =>
  rows.map((r) => `    ${(r["QUERY PLAN"] ?? "").replace(/'\[[^\]]*\]'::vector/g, "'[1,024 numbers]'::vector")}`).join("\n");
const usesIndex = (text: string) => /hnsw/i.test(text);

try {
  const company = await companyConnection(orgId);

  // 1. The real search, as the Worker runs it.
  const real = await readOnlyAs(company.connectorUrl, orgId, async (db) => {
    const sample = await db.query<{ embedding: string; model: string }>(
      "SELECT embedding::text AS embedding, embedding_model AS model FROM policy_passages WHERE org_id = $1 LIMIT 1",
      [orgId],
    );
    const row = sample.rows[0];
    if (!row) throw new Error(`'${orgId}' has no passages in ${company.binding}. Run npm run embed first.`);
    const { rows } = await db.query<Record<string, string>>(`EXPLAIN (COSTS OFF) ${POLICY_SEARCH_SQL}`, [
      orgId,
      row.embedding,
      row.model,
      3,
    ]);
    const count = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1", [orgId]);
    return { text: plan(rows), embedding: row.embedding, passages: count.rows[0]?.n ?? 0 };
  });
  console.log(`\n1. search_sales_policy's search for '${orgId}' (${real.passages} passages, ${company.binding}), as stockroom_app:\n`);
  console.log(real.text);
  console.log(
    usesIndex(real.text)
      ? "\n   It uses the HNSW index."
      : "\n   No vector index: it reads this company's passages by the primary key (or scans them),\n" +
          "   measures every one exactly, sorts by distance and keeps three. At this size that's\n" +
          "   cheaper than the index, and exact.",
  );

  if (!company.ownerUrl) {
    console.log("\n(Set the owner connection string in .env for parts 2 and 3.)");
  } else {
    // 2. What an index plan looks like: sequential scans off, as the owner.
    //    On Neon the owner bypasses row-level security, so this covers every
    //    company and the planner can walk the HNSW index. An owner held to
    //    the policies (a local Postgres) still gets the company filter, and
    //    the primary key wins again.
    const forced = await readOnlyAs(company.ownerUrl, null, async (db) => {
      const bypass = await db.query<{ bypass: boolean }>(
        "SELECT rolbypassrls OR rolsuper AS bypass FROM pg_roles WHERE rolname = current_user",
      );
      await db.query("SELECT set_config('enable_seqscan', 'off', true)");
      const { rows } = await db.query<Record<string, string>>(
        "EXPLAIN (COSTS OFF) SELECT org_id, document_id, line FROM policy_passages ORDER BY embedding <=> $1::vector LIMIT 3",
        [real.embedding],
      );
      return { text: plan(rows), bypass: bypass.rows[0]?.bypass === true };
    });
    console.log("\n2. The same kind of search with sequential scans switched off, as the owner:\n");
    console.log(forced.text);
    console.log(
      usesIndex(forced.text)
        ? "\n   That's an index plan: the HNSW index walks to the nearest vectors without measuring every row.\n" +
            "   Note it covers every company: the company filter would come after it (migration 0012 explains)."
        : forced.bypass
          ? "\n   Even now the index isn't used: check migration 0012 was applied to this database."
          : "\n   Your owner role is held to row-level security here, so the company filter stays and the\n" +
              "   primary key still wins. On Neon the owner bypasses it, and this plan uses the HNSW index.",
    );

    // 3. Storage and cost: the company's own rows for the per-passage sizes
    //    (row-level security lets the owner see them with the company set),
    //    and the whole index for its share per passage.
    const size = await readOnlyAs(company.ownerUrl, orgId, async (db) => {
      const own = await db.query<{ passages: number; row_bytes: number; embedding_bytes: number; text_chars: number }>(
        `SELECT count(*)::int AS passages, coalesce(avg(pg_column_size(p.*)), 0)::float8 AS row_bytes,
                coalesce(avg(pg_column_size(p.embedding)), 0)::float8 AS embedding_bytes,
                coalesce(avg(length(p.content)), 0)::float8 AS text_chars
         FROM public.policy_passages AS p WHERE p.org_id = $1`,
        [orgId],
      );
      const index = await db.query<{ hnsw_bytes: number; all_rows: number }>(
        `SELECT pg_relation_size('public.policy_passages_embedding_hnsw')::float8 AS hnsw_bytes,
                greatest(n_live_tup, 1)::float8 AS all_rows
         FROM pg_stat_user_tables WHERE relid = 'public.policy_passages'::regclass`,
      );
      return { ...own.rows[0]!, ...index.rows[0]! };
    });
    const mb = (bytes: number) => `${(bytes / 1_000_000).toFixed(2)} MB`;
    const indexPerPassage = size.hnsw_bytes / size.all_rows;
    const tokensPer1000 = (size.text_chars / CHARACTERS_PER_TOKEN) * 1000;
    const neurons = (tokensPer1000 / 1_000_000) * BGE_M3_NEURONS_PER_MILLION_TOKENS;
    const dollars = (tokensPer1000 / 1_000_000) * BGE_M3_DOLLARS_PER_MILLION_TOKENS;
    console.log(`\n3. Storage and cost (measured on '${orgId}': ${size.passages} passages, ${company.binding}):\n`);
    console.log(`   one embedding:          ${Math.round(size.embedding_bytes).toLocaleString("en")} bytes (1,024 numbers x 4 bytes, plus a small header)`);
    console.log(`   one rule's text:        about ${Math.round(size.text_chars)} characters`);
    console.log(`   one whole row:          ${Math.round(size.row_bytes).toLocaleString("en")} bytes, so about ${mb(size.row_bytes * 1000)} per 1,000 passages`);
    console.log(
      `   HNSW index:             about ${mb(indexPerPassage * 1000)} per 1,000 passages ` +
        `(${mb(size.hnsw_bytes)} for about ${Math.round(size.all_rows)} rows; each entry holds the vector again)`,
    );
    console.log(
      `   Workers AI, per 1,000:  about ${Math.round(tokensPer1000).toLocaleString("en")} tokens to embed, ` +
        `${neurons.toFixed(1)} neurons, $${dollars.toFixed(5)} ` +
        `(free: ${FREE_NEURONS_PER_DAY.toLocaleString("en")} neurons a day; each question embedded costs about the same as one rule)`,
    );
    console.log(
      "\n   Tokens are estimated at 4 characters each. With few rows the index figure overstates it: an index\n" +
        "   starts at a few fixed 8 KB pages. The embedding size is the number to multiply.",
    );
  }
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
