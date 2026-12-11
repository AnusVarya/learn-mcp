import { env } from "cloudflare:workers";
import {
  checkEmbeddings,
  type Embedder,
  embeddingsSetting,
  inBatches,
  testEmbedder,
  WORKERS_AI_BATCH_SIZE,
  WORKERS_AI_MODEL,
} from "./embeddings";

// The Worker's embedder: bge-m3 through the AI binding (wrangler.jsonc), or
// the offline test embedder when EMBEDDINGS is "test" (the tests set it in
// vitest.config.ts; the deployed server never does).

/** What the AI binding must be able to do here: run bge-m3 on a list of texts. */
export type EmbeddingsRunner = {
  run(model: typeof WORKERS_AI_MODEL, inputs: { text: string[] }): Promise<unknown>;
};

/** bge-m3 through a Workers AI binding, checked before anything uses it. */
export function workersAiEmbedder(ai: EmbeddingsRunner): Embedder {
  return {
    model: WORKERS_AI_MODEL,
    async embed(texts) {
      const vectors: number[][] = [];
      for (const batch of inBatches(texts, WORKERS_AI_BATCH_SIZE)) {
        const result = await ai.run(WORKERS_AI_MODEL, { text: batch });
        // For a list of texts the answer is { shape, data }; any other shape
        // (an async-queue ticket, a query ranking) is a failure here.
        const data = typeof result === "object" && result !== null && "data" in result ? result.data : undefined;
        vectors.push(...checkEmbeddings(data, batch.length, WORKERS_AI_MODEL));
      }
      return vectors;
    },
  };
}

/** The embedder this Worker uses, from its EMBEDDINGS setting. */
export function embedder(): Embedder {
  return embeddingsSetting(env.EMBEDDINGS) === "test" ? testEmbedder : workersAiEmbedder(env.AI);
}

/** Embeds a single text, such as a question. */
export async function embedOne(text: string, using: Embedder = embedder()): Promise<number[]> {
  const [vector] = await using.embed([text]);
  if (!vector) throw new Error(`${using.model} returned no embedding.`);
  return vector;
}
