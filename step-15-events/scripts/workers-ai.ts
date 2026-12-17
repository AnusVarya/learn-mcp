import {
  checkEmbeddings,
  type Embedder,
  inBatches,
  WORKERS_AI_BATCH_SIZE,
  WORKERS_AI_MODEL,
} from "../src/search/embeddings.ts";

// bge-m3 on Workers AI, called from your machine (npm run embed) through
// Cloudflare's REST API, because the AI binding only exists inside a Worker.
// Same model, so the same embeddings, as the Worker's search uses.
//
// The token comes from .env (git-ignored) as WORKERS_AI_API_TOKEN, never
// CLOUDFLARE_API_TOKEN: Wrangler picks up a CLOUDFLARE_API_TOKEN it finds and
// would use it for deploys too, with only the Workers AI permissions.

const ACCOUNT_ID = /^[0-9a-f]{32}$/;

type RestAnswer = {
  success?: boolean;
  errors?: Array<{ code?: number; message?: string }>;
  result?: { shape?: number[]; data?: unknown };
};

export function workersAiRestEmbedder(accountId: string | undefined, token: string | undefined): Embedder {
  if (!accountId || !ACCOUNT_ID.test(accountId)) {
    throw new Error(
      "Set WORKERS_AI_ACCOUNT_ID in .env to your Cloudflare account ID (32 hex characters, " +
        "shown on the Workers & Pages overview in the dashboard).",
    );
  }
  if (!token) {
    throw new Error(
      "Set WORKERS_AI_API_TOKEN in .env: an API token with the Workers AI Read and Edit permissions " +
        "(Cloudflare dashboard, My Profile, API Tokens). Or set EMBEDDINGS=test to load with the test embedder.",
    );
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${WORKERS_AI_MODEL}`;
  return {
    model: WORKERS_AI_MODEL,
    async embed(texts) {
      const vectors: number[][] = [];
      for (const batch of inBatches(texts, WORKERS_AI_BATCH_SIZE)) {
        const response = await fetch(url, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ text: batch }),
        });
        const answer = (await response.json().catch(() => ({}))) as RestAnswer;
        if (!response.ok || answer.success === false) {
          const why = answer.errors?.map((e) => e.message).filter(Boolean).join("; ") || response.statusText;
          throw new Error(`Workers AI refused the request (HTTP ${response.status}): ${why}`);
        }
        if (!Array.isArray(answer.result?.data)) {
          // Say what came back instead, so the cause is visible (a queued
          // request, a different shape), without printing any vectors.
          const keys = answer.result && typeof answer.result === "object" ? Object.keys(answer.result).join(", ") : "nothing";
          throw new Error(
            `${WORKERS_AI_MODEL} returned no embeddings for a batch of ${batch.length} texts ` +
              `(the answer's result had: ${keys || "no fields"}). Nothing was stored.`,
          );
        }
        vectors.push(...checkEmbeddings(answer.result.data, batch.length, WORKERS_AI_MODEL));
      }
      return vectors;
    },
  };
}
