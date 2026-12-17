import { hostAddresses } from "./callback-url";

// One signed POST to a subscriber's callback URL, in the Standard Webhooks
// format the Events extension uses (https://www.standardwebhooks.com/). The
// signature lets the receiver check that the event came from us and wasn't
// changed on the way.

const TIMEOUT_MS = 10_000;
/** Far more than the echo of a challenge needs. */
const MAX_REPLY_BYTES = 4_096;

export type Post = {
  url: URL;
  /** The client's secret, and for a short while after it changes the old one too. */
  secrets: string[];
  /** Says which message this is. A retry of the same message has the same one. */
  webhookId: string;
  subscriptionId: string;
  body: unknown;
};

/** The extension's words for why a callback failed. They never include what the endpoint said. */
export type CallbackError = "connection_refused" | "timeout" | "http_4xx" | "http_5xx" | "challenge_failed";

export type PostResult =
  | { ok: true; response: Response }
  /** `final`: trying again can't help. */
  | { ok: false; final: boolean; error: CallbackError };

const SECRET = /^whsec_([A-Za-z0-9+/]+={0,2})$/;

/** The secret's bytes, or null if it isn't "whsec_" and the base64 of 24 to 64 bytes. */
export function secretBytes(secret: string): Uint8Array<ArrayBuffer> | null {
  const encoded = SECRET.exec(secret)?.[1];
  if (!encoded) return null;
  try {
    const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
    return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
  } catch {
    return null;
  }
}

/** "v1,<signature>" over the ID, the time and the exact body that is sent. */
export async function sign(secret: string, webhookId: string, timestamp: number, body: string): Promise<string> {
  const bytes = secretBytes(secret);
  if (!bytes) throw new Error("A stored webhook secret isn't valid.");
  const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${webhookId}.${timestamp}.${body}`));
  return `v1,${btoa(String.fromCharCode(...new Uint8Array(signature)))}`;
}

/** Sends it once. The caller has checked the URL; its host's addresses are checked here, on every send. */
export async function post({ url, secrets, webhookId, subscriptionId, body }: Post): Promise<PostResult> {
  const addresses = await hostAddresses(url.hostname);
  if (addresses !== "public") return { ok: false, final: addresses === "private", error: "connection_refused" };

  const text = JSON.stringify(body);
  // Signed afresh on every attempt, because receivers refuse an old timestamp.
  const timestamp = Math.floor(Date.now() / 1000);
  const signatures = await Promise.all(secrets.map((secret) => sign(secret, webhookId, timestamp, text)));
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-id": webhookId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": signatures.join(" "),
        "X-MCP-Subscription-Id": subscriptionId,
      },
      body: text,
      // A redirect comes back as a 3xx answer, which counts as a failure below,
      // instead of being followed to a URL nobody checked.
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    return { ok: false, final: false, error: (error as Error).name === "TimeoutError" ? "timeout" : "connection_refused" };
  }
  if (response.ok) return { ok: true, response };
  await response.body?.cancel();
  // 410 (no longer wanted) and 413 (too large) are the two the extension says never to repeat.
  const final = response.status === 410 || response.status === 413;
  return { ok: false, final, error: response.status >= 500 ? "http_5xx" : "http_4xx" };
}

/**
 * Asks a new callback URL to repeat a random value, so that nobody can make us
 * send events to an endpoint that never asked for them. No event goes out
 * before this succeeds. Returns null if it did, or why not.
 */
export async function verifyCallback(target: { url: URL; secret: string; subscriptionId: string }): Promise<CallbackError | null> {
  const challenge = randomId();
  const result = await post({
    url: target.url,
    secrets: [target.secret],
    webhookId: `msg_verification_${randomId()}`,
    subscriptionId: target.subscriptionId,
    body: { type: "verification", challenge },
  });
  if (!result.ok) return result.error;
  try {
    const reply: unknown = JSON.parse(await readStart(result.response));
    const echoed = typeof reply === "object" && reply !== null ? (reply as { challenge?: unknown }).challenge : undefined;
    return typeof echoed === "string" && sameText(echoed, challenge) ? null : "challenge_failed";
  } catch {
    return "challenge_failed";
  }
}

/** 32 letters and digits from a secure source. */
export const randomId = () => crypto.randomUUID().replaceAll("-", "");

/** Compares without stopping at the first difference, which would tell a guesser how much was right. */
function sameText(a: string, b: string): boolean {
  const [x, y] = [new TextEncoder().encode(a), new TextEncoder().encode(b)];
  return x.byteLength === y.byteLength && crypto.subtle.timingSafeEqual(x, y);
}

/** The start of a reply, so an endless one can't fill the Worker's memory. */
async function readStart(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  for (let bytes = 0; bytes < MAX_REPLY_BYTES; ) {
    const { done, value } = await reader.read();
    if (done) return text;
    bytes += value.byteLength;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel();
  return text;
}
