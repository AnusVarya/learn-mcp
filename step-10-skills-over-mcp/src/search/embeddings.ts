// Embeddings (book lesson 19.13, field guide F4): a model turns a piece of
// text into a list of numbers, and texts with similar meanings get similar
// lists. A search embeds the question and compares it with the embedded
// passages by cosine distance (pgvector's <=>).
//
// Why the question and the passages must use the same model: each model has
// its own "map" of meaning. Its numbers only mean something next to other
// numbers from the same model, the way a grid reference only means something
// on the map it came from. A question embedded by one model and passages by
// another are points on two different maps: the distance between them is a
// number, but it says nothing about meaning, so the search would return
// confident nonsense. That's why every stored embedding records its model,
// and a search only compares rows from the model that embedded the question.
//
// No imports: the Worker (src/search/embed.ts) and the Node.js scripts
// (scripts/embed.ts) both use this file.

/** bge-m3 makes 1,024 numbers per text, and the columns are vector(1024). */
export const EMBEDDING_DIMENSIONS = 1024;

/** The real model, on Workers AI. Also the name stored with its embeddings. */
export const WORKERS_AI_MODEL = "@cf/baai/bge-m3";

/** The stand-in for tests and CI. Not a model: see testEmbedder below. */
export const TEST_MODEL = "test-lexicon-v1";

/**
 * Texts per Workers AI call. Cloudflare's model page doesn't state a batch
 * limit. Measured: 16 texts in one call came back as embeddings, 17 came back
 * without them (npm run embed, December 2026). So batches stay well under 16.
 */
export const WORKERS_AI_BATCH_SIZE = 10;

export type Embedder = {
  /** Stored with every embedding, and used to compare only like with like. */
  readonly model: string;
  /** One embedding per text, in the same order. Throws rather than return a bad one. */
  embed(texts: readonly string[]): Promise<number[][]>;
};

/** Which embedder to use: the EMBEDDINGS setting. */
export type EmbeddingsSetting = "workers-ai" | "test";

/**
 * Reads the EMBEDDINGS setting. Unset means the real model. Anything other
 * than the two known values is an error, so a typo can't quietly switch the
 * deployed server to the test embedder, or the tests to a network call.
 */
export function embeddingsSetting(value: unknown): EmbeddingsSetting {
  if (value === undefined || value === "" || value === "workers-ai") return "workers-ai";
  if (value === "test") return "test";
  throw new Error(`EMBEDDINGS must be "workers-ai" or "test", not ${JSON.stringify(value)}.`);
}

/**
 * Checks a model's answer: exactly one embedding per text, each with exactly
 * 1,024 finite numbers. Cloudflare's pages list bge-m3's price but not its
 * dimensions, so nothing is assumed: a different shape fails loudly here,
 * before anything is stored or compared.
 */
export function checkEmbeddings(vectors: unknown, expectedCount: number, model: string): number[][] {
  if (!Array.isArray(vectors)) {
    throw new Error(`${model} returned no list of embeddings.`);
  }
  if (vectors.length !== expectedCount) {
    throw new Error(`${model} returned ${vectors.length} embeddings for ${expectedCount} texts.`);
  }
  vectors.forEach((vector: unknown, i) => {
    if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
      const got = Array.isArray(vector) ? `${vector.length} numbers` : "something that isn't a list";
      throw new Error(
        `${model} returned ${got} for text ${i + 1}; the columns are vector(${EMBEDDING_DIMENSIONS}), ` +
          `so every embedding must have exactly ${EMBEDDING_DIMENSIONS} numbers. Nothing was stored.`,
      );
    }
    if (!vector.every((n: unknown) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error(`${model} returned an embedding for text ${i + 1} with a value that isn't a finite number.`);
    }
  });
  return vectors as number[][];
}

/** pgvector's text form, '[0.1,0.2,...]', sent as a parameter and cast with ::vector. */
export function toVectorLiteral(vector: readonly number[]): string {
  return `[${vector.join(",")}]`;
}

/** Splits a list into runs of at most `size`, in order. */
export function inBatches<T>(items: readonly T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size));
  return batches;
}

// ---------------------------------------------------------------------------
// The test embedder (field guide F4's "test-lexicon-v1").
//
// Deterministic and offline: the same text always gives the same numbers,
// with no network and no Cloudflare account, so unit tests and CI can run
// anywhere. It is NOT a model. It maps words to "concepts" with a short fixed
// word list (so "send back" and "return" count as the same), hashes each
// concept to one of the 1,024 positions, and scales the result to length 1.
// Each concept sets two positions (two different hashes), so when two
// unrelated words happen to share one position, it counts for half.
// It tests the wiring (the right company, citations, the threshold, the
// model check), never the quality of search by meaning: that's measured with
// the real model (npm run eval:retrieval, instruction 7).
// ---------------------------------------------------------------------------

/** Phrases rewritten to one concept before the text is split into words. */
const PHRASES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bnew customers?\b|\bfirst orders?\b/g, " newcustomer "],
  [/\bsend(ing)? (it |them )?back\b|\bbring(ing)? (it |them )?back\b|\btake (it |them )?back\b/g, " return "],
  [/\bmoney back\b/g, " refund "],
  [/\bpay(ing)? later\b|\bon account\b|\bbuy now\b/g, " credit "],
  [/\bpercent\b|%/g, " percent "],
  [/\bpast (the |its )?expiry\b|\bexpired\b/g, " expiry "],
];

/** Words mapped to a concept. Anything not listed stands for itself. */
const LEXICON: Readonly<Record<string, string>> = {
  discount: "discount", discounts: "discount", discounted: "discount", off: "discount", reduction: "discount",
  rebate: "discount", cheaper: "discount", markdown: "discount",
  return: "return", returns: "return", returned: "return", returning: "return", exchange: "return",
  refund: "refund", refunds: "refund", refunded: "refund", reimburse: "refund", "credit-note": "refund",
  credit: "credit", terms: "credit", owe: "credit", owes: "credit", owing: "credit", invoice: "invoice",
  invoices: "invoice", bill: "invoice", bills: "invoice", overdue: "late", late: "late", unpaid: "late",
  hold: "hold", blocked: "hold", stop: "hold", approval: "approve", approve: "approve", approved: "approve",
  permission: "approve", sign: "approve", manager: "manager", boss: "manager", damaged: "damaged",
  broken: "damaged", leaking: "damaged", torn: "damaged", short: "short", missing: "short", opened: "opened",
  open: "opened", unopened: "unopened", sealed: "unopened", days: "days", day: "days", week: "days",
  weeks: "days", limit: "limit", maximum: "limit", most: "limit", cap: "limit", capped: "limit",
  bulk: "bulk", cartons: "bulk", carton: "bulk", wholesale: "bulk", large: "bulk", cash: "cash",
  delivery: "delivery", delivered: "delivery", deliveries: "delivery", collect: "collect", collected: "collect",
  pickup: "collect", courier: "collect", saffron: "saffron", oil: "oil", ghee: "oil",
  agree: "approve", agrees: "approve", ok: "approve", allowed: "allow", allow: "allow", permitted: "allow",
  goods: "good", good: "good", items: "good", item: "good", boxes: "good", box: "good", stock: "good",
  products: "good", product: "good", long: "days", until: "days", soon: "days", quickly: "days",
};

/** Words that carry no meaning for these policies. */
const STOPWORDS = new Set(
  ("a an the and or but if of to in on at by for from with without as is are was were be been being it its this " +
    "that these those i we you they he she my our your their me us them can could may might must should would will " +
    "do does did not no any all each every some what which who whom when where why how than then there here so up " +
    "out about into over under after before again more less only own same too very just also get gets got give gives " +
    "given giving customer customers has have had need needs much within don doesn isn").split(" "),
);

/** The position reserved for "no concept at all", which no concept hashes to. */
const NOTHING = EMBEDDING_DIMENSIONS - 1;

/** FNV-1a: a small, fixed hash, so a concept lands on the same position everywhere. */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/** A very light stemmer: "reaching" and "reaches" both become "reach". */
function stem(word: string): string {
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && /(ch|sh|x|ss)es$/.test(word)) return word.slice(0, -2);
  return word.length > 3 ? word.replace(/s$/, "") : word;
}

/** The concepts in a text, in order. Exported for the tests. */
export function testConcepts(text: string): string[] {
  let lowered = text.toLowerCase();
  for (const [pattern, concept] of PHRASES) lowered = lowered.replace(pattern, concept);
  const concepts: string[] = [];
  for (const raw of lowered.split(/[^a-z0-9-]+/)) {
    // Numbers and amounts are left out on purpose: embeddings handle them
    // badly (lesson 19.14), and this stand-in shouldn't pretend otherwise.
    if (raw.length < 2 || STOPWORDS.has(raw) || /^\d/.test(raw)) continue;
    const word = LEXICON[raw] ?? LEXICON[raw.replace(/s$/, "")] ?? stem(raw);
    if (!STOPWORDS.has(word)) concepts.push(word);
  }
  return concepts;
}

function testVector(text: string): number[] {
  const vector: number[] = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  for (const concept of testConcepts(text)) {
    for (const position of [fnv1a(concept) % NOTHING, fnv1a(`#${concept}`) % NOTHING]) {
      vector[position] = (vector[position] ?? 0) + 1; // 0 .. 1,022: never NOTHING
    }
  }
  // A text with no concepts ("?") gets the reserved position, not all zeros:
  // cosine distance to an all-zero vector isn't defined.
  if (!vector.some((n) => n !== 0)) vector[NOTHING] = 1;
  const length = Math.sqrt(vector.reduce((sum, n) => sum + n * n, 0));
  return vector.map((n) => n / length);
}

export const testEmbedder: Embedder = {
  model: TEST_MODEL,
  async embed(texts) {
    return checkEmbeddings(texts.map(testVector), texts.length, TEST_MODEL);
  },
};
