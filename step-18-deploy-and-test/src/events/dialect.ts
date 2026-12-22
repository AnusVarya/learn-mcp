import type { SalesEvent } from "./definitions";

// The one place that knows ChatGPT is different.
//
// The Events extension is final (SEP-3415), and this server follows it. ChatGPT
// shipped from an earlier draft, before the extension had a name or its error
// numbers (https://developers.openai.com/plugins/build/mcp-events). Four things
// differ, so each subscription remembers which kind of client made it:
//   - it looks for a top-level "events" capability (protocol.ts sends both);
//   - webhook-id must be the event's ID, where the final spec forbids that;
//   - a failed callback check has another error number;
//   - unsubscribing twice must succeed, where the final spec answers NotFound.
// When ChatGPT moves to the final extension, delete this file and its uses.

const CHATGPT_HOST = /(^|\.)(chatgpt\.com|openai\.com)$/;

const hostOf = (value: string) => {
  try {
    return new URL(value).hostname;
  } catch {
    return ""; // a client registered by name, not by URL
  }
};

/** Whether this client follows the draft: known by its client ID, or by where its events go. */
export const followsDraft = (clientId: string, callbackUrl: string) => CHATGPT_HOST.test(hostOf(clientId)) || CHATGPT_HOST.test(hostOf(callbackUrl));

export const webhookIdFor = (event: SalesEvent, stored: string, draft: boolean) => (draft ? event.eventId : stored);
export const callbackErrorCode = (draft: boolean) => (draft ? -32015 : -32027);
