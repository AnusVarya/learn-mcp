import { env } from "cloudflare:workers";
import { beforeEach, vi } from "vitest";

// Runs before each test. Every test that creates an order would otherwise put
// a real message on the local events queue, and the Worker would work on it in
// the background, after the test that caused it has finished. The event tests
// watch the queue themselves (captureQueue in event-helpers.ts).
beforeEach(() => {
  vi.spyOn(env.SALES_EVENTS, "sendBatch").mockResolvedValue({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } });
});
