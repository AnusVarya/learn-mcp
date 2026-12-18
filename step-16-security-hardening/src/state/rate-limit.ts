// The per-user write limit (step 11), counted in each user's UserState object
// (src/state/user-state.ts): at most WRITE_LIMIT write-tool calls in any
// WRITE_WINDOW_MS, per person per company, since the object is named
// org:<orgId>:user:<userId>. A sliding window: each call's time is kept for
// one window, so the limit never resets all at once at the top of a minute.

export const WRITE_LIMIT = 20;
export const WRITE_WINDOW_MS = 60 * 1000;

export type WriteSlot =
  | { ok: true; remaining: number }
  | { ok: false; retryAfterSeconds: number; reason?: undefined }
  | { ok: false; reason: string; retryAfterSeconds?: undefined };
