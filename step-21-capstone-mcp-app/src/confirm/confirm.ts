import {
  type CallToolResult,
  createRequestStateCodec,
  type InputRequiredResult,
  inputRequired,
  inputResponse,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import * as z from "zod";
import { logSafely } from "../db/safe-error";
import { userState } from "../state/user-state-stub";
import type { TenantContext } from "../tenant/context";
import { tenantEnvelope } from "../tenant/keys";

// Step 16: the person confirms a destructive or irreversible action before it
// happens, so neither the model nor text it read (book lesson 17.7) can do it
// alone. Threat model risk R1.
//
// How it works, statelessly (MCP 2026-07-28, "Multi round-trip requests"):
//
//   1. The tool is called. It checks the write limit, the role and the
//      arguments as usual, then calls requireConfirmation, which answers
//      input_required: a form-mode elicitation saying exactly what will
//      happen and asking the person to type a word (or the email, or the
//      document name), plus a sealed requestState.
//   2. The client shows the form and retries the same call with the answer
//      (inputResponses) and the requestState it was given.
//   3. requireConfirmation checks the requestState (sealed, not expired, for
//      this company, user, tool and these exact arguments), the typed word,
//      and that this confirmation hasn't been used before. Only then does it
//      return null and the tool goes ahead.
//
// Clients that can't show a form get the same thing in two plain calls: the
// first returns the summary and the sealed confirmation as its result, and the
// second must send that confirmation back with the word the person typed.
//
// The form asks only for a word to type. It never asks for a password, a
// token, a card number or anything else secret: the MCP spec forbids that in
// form mode, and nothing here needs one.

/** Whether the client can show a form. Naming no elicitation mode at all means forms. */
export function supportsForms(ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const capabilities = envelope?.["io.modelcontextprotocol/clientCapabilities"] as
    | { elicitation?: { form?: unknown; url?: unknown } }
    | undefined;
  const elicitation = capabilities?.elicitation;
  return elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined);
}

/** How long a confirmation stays valid: long enough to read and type, short enough to be useless later. */
/** Whether the client can be asked to open a URL (URL-mode elicitation), used to pay outside the chat. */
export function supportsUrls(ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const capabilities = envelope?.["io.modelcontextprotocol/clientCapabilities"] as { elicitation?: { url?: unknown } } | undefined;
  return capabilities?.elicitation?.url !== undefined;
}

export const CONFIRMATION_TTL_SECONDS = 5 * 60;

/** The key of the one input request (the form) in inputRequests and inputResponses. */
export const CONFIRM_INPUT = "confirm";

/** What the form asks for: one short text field, nothing secret. */
export const ConfirmForm = z.object({
  typed: z
    .string()
    .max(320)
    .meta({ title: "Type to confirm", description: "Type exactly what the message above asks for. Leave it empty to cancel." }),
});

/**
 * The two arguments every confirmed tool accepts, for clients without forms.
 * The model leaves both out on the first call.
 */
export const ConfirmationArgs = {
  confirmation: z
    .string()
    .max(4096)
    .optional()
    .describe(
      "Leave out on the first call. Only if a first call returned 'Nothing has been done yet' with a confirmation: " +
        "send that confirmation back here, with the other arguments exactly as before.",
    ),
  typed_confirmation: z
    .string()
    .max(320)
    .optional()
    .describe(
      "Only together with confirmation: exactly what the person typed when you showed them the summary and asked " +
        "them to type the confirmation word. Never type it for them.",
    ),
};

/** One sentence each confirmed tool adds to its description. */
export const CONFIRMATION_NOTE =
  " It asks the user to confirm first, by typing a word in a form. If the client can't show forms, the first call " +
  "returns 'Nothing has been done yet' with a summary and a confirmation: show the user the summary, ask them to " +
  "type the word it names, then call again with the same arguments plus confirmation and typed_confirmation.";

/** What a tool asks the person to confirm. */
export type ConfirmationRequest = {
  /** The tool's name, as registered. */
  tool: string;
  /** The tool's arguments as it received them (confirmation fields included; they're taken out here). */
  args: Record<string, unknown>;
  /** Exactly what will happen, in plain words, for the person to read. */
  summary: string;
  /** What the person must type: a word the tool names, an email address or a document name. Not case-sensitive. */
  typeToConfirm: string;
};

/** What the sealed state carries. Signed, not encrypted: the client can read it, so it holds nothing private. */
type SealedConfirmation = { tool: string; nonce: string };

/**
 * The value the codec binds the state to: company, user, tool and arguments.
 *
 * THIS is everything a confirmation is tied to. The SDK's codec binds only
 * what this function returns (as an HMAC tag, never the raw string), so
 * anything left out of it could be changed between the two calls without the
 * seal noticing. For example, with remove_member called with
 * { email: "amina@client.pk" } by user u1 in company o1, it returns:
 *
 *   "stockroom.confirm.v1\0o1\0u1\0remove_member\0{\"email\":\"amina@client.pk\"}"
 *
 * - "stockroom.confirm.v1": what the state is for, so a requestState minted
 *   for anything else (with the same key) can never pass as a confirmation.
 * - orgId and userId: from the verified token and the membership row, never
 *   from arguments. Another user, or the same user in another company, gets a
 *   different binding, so their retry is refused.
 * - the tool name: a confirmation for another tool can't approve remove_member.
 * - the arguments, as canonical JSON (keys sorted at every level), without
 *   confirmation and typed_confirmation: change any argument and the binding
 *   no longer matches. Sorting the keys means the same arguments sent in a
 *   different order still match.
 *
 * The separator is a NUL character, which none of the parts can contain
 * unescaped (IDs are plain text and JSON escapes control characters), so two
 * different sets of parts can't join into the same string.
 */
export function confirmationBinding(tenant: Pick<TenantContext, "orgId" | "userId">, tool: string, args: Record<string, unknown>): string {
  return ["stockroom.confirm.v1", tenant.orgId, tenant.userId, tool, canonicalJson(withoutConfirmation(args))].join("\0");
}

/** The arguments without the two confirmation fields, which aren't part of what is being confirmed. */
function withoutConfirmation(args: Record<string, unknown>): Record<string, unknown> {
  const { confirmation: _c, typed_confirmation: _t, ...rest } = args;
  return rest;
}

/** JSON with object keys sorted at every level, so the same arguments always give the same text. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

/**
 * The SDK's HMAC-SHA256 codec, made for this one call: its bind returns the
 * binding above. The key is the CONFIRMATION_KEY Wrangler secret, used for
 * nothing else. The codec does the sealing, the expiry and the constant-time
 * checks; a missing or short key throws, and confirmations fail closed.
 */
function codecFor(binding: string, ttlSeconds = CONFIRMATION_TTL_SECONDS) {
  return createRequestStateCodec<SealedConfirmation>({ key: confirmationKey(env.CONFIRMATION_KEY), ttlSeconds, bind: () => binding });
}

/** The server isn't set up for confirmations: retrying won't help, only the operator can fix it. */
export class ConfirmationKeyMissing extends Error {
  constructor() {
    super("The CONFIRMATION_KEY secret is missing or shorter than 32 bytes. Set it with: npx wrangler secret put CONFIRMATION_KEY");
    this.name = "ConfirmationKeyMissing";
  }
}

/**
 * The key, checked. Without this, a missing secret reaches the SDK's codec
 * as undefined and fails as "undefined is not iterable", which names nothing
 * (it happened on the first deploy: the secret had been created under the
 * wrong name). Exported for the tests.
 */
export function confirmationKey(value: unknown): string {
  if (typeof value !== "string" || new TextEncoder().encode(value).byteLength < 32) throw new ConfirmationKeyMissing();
  return value;
}

/**
 * Seals a confirmation for `request`. Exported for the tests, which seal one
 * with a 1-second lifetime to prove an expired one is refused.
 */
export async function sealConfirmation(
  tenant: Pick<TenantContext, "orgId" | "userId">,
  request: Pick<ConfirmationRequest, "tool" | "args">,
  ctx: ServerContext,
  ttlSeconds = CONFIRMATION_TTL_SECONDS,
): Promise<string> {
  const payload: SealedConfirmation = { tool: request.tool, nonce: crypto.randomUUID() };
  return codecFor(confirmationBinding(tenant, request.tool, request.args), ttlSeconds).mint(payload, ctx);
}

/** Why a confirmation was refused, in words for the person. Nothing was done in every case. */
const REFUSED = {
  missing:
    "Nothing was done: the confirmation's sealed state was missing from the retry. Call the tool again with the " +
    "same arguments to ask the user afresh.",
  invalid:
    "Nothing was done: this confirmation isn't valid for this call. It has expired (they last 5 minutes), was " +
    "changed, was made for different arguments, or belongs to another user or company. Call the tool again with " +
    "the arguments the user wants, to ask them afresh.",
  mismatch: (expected: string) =>
    `Nothing was done: what the user typed didn't match "${expected}". Call the tool again to ask them afresh if they still want this.`,
  used: "Nothing was done: this confirmation has already been used once. Call the tool again to ask the user afresh.",
  declined: "Nothing was done: the user cancelled. Don't call this tool again unless they ask for it.",
  unavailable: "Nothing was done: confirmations can't be checked just now. It's safe to try again in a moment.",
  misconfigured:
    "Nothing was done: this server isn't set up to ask for confirmations (its confirmation key is missing). " +
    "Tell the user to ask whoever runs the server to fix it. Don't retry: it won't work until they do.",
} as const;

const refuse = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });

/** Compares what was typed with what was asked for: trimmed, not case-sensitive. */
const matches = (typed: unknown, expected: string) =>
  typeof typed === "string" && typed.trim().toLowerCase() === expected.trim().toLowerCase();

/**
 * Asks the person to confirm `request`, or checks that they have. Returns
 * null when the tool may go ahead, and otherwise the result the tool must
 * return instead: the form (input_required), the two-call summary, or a
 * refusal. Call it after the role and argument checks, right before the
 * change, so nobody is asked to confirm something they couldn't do anyway.
 */
export async function requireConfirmation(
  ctx: ServerContext,
  tenant: TenantContext,
  request: ConfirmationRequest,
): Promise<CallToolResult | InputRequiredResult | null> {
  const binding = confirmationBinding(tenant, request.tool, request.args);
  const sentBack = request.args.confirmation;

  try {
    // Two plain calls: the client has no forms, or the model is sending back a confirmation from a first call.
    if (typeof sentBack === "string" || !supportsForms(ctx)) {
      if (typeof sentBack !== "string") {
        const confirmation = await sealConfirmation(tenant, request, ctx);
        return {
          isError: true, // not done yet: the SDK then doesn't expect the tool's normal output
          content: [
            {
              type: "text",
              text:
                `Nothing has been done yet. ${request.summary}\n\nShow the user exactly that, and ask them to type ` +
                `"${request.typeToConfirm}" if they want it. Then call ${request.tool} again with the same arguments, ` +
                `plus confirmation set to the value below and typed_confirmation set to exactly what they typed. ` +
                `It expires in ${CONFIRMATION_TTL_SECONDS / 60} minutes.\n\nconfirmation: ${confirmation}`,
            },
          ],
          structuredContent: { confirmation_required: true, summary: request.summary, type_to_confirm: request.typeToConfirm, confirmation },
        };
      }
      const sealed = await verify(sentBack, binding, ctx);
      if (!sealed) return refuse(REFUSED.invalid);
      if (!matches(request.args.typed_confirmation, request.typeToConfirm)) return refuse(REFUSED.mismatch(request.typeToConfirm));
      return (await useOnce(tenant, sealed)) ? null : refuse(REFUSED.used);
    }

    // A form (elicitation), on a client that declared it can show one.
    const answer = inputResponse(ctx.mcpReq.inputResponses, CONFIRM_INPUT);
    const state = ctx.mcpReq.requestState<string>();
    if (answer.kind === "missing" && state === undefined) {
      // First round: ask.
      return inputRequired({
        inputRequests: {
          [CONFIRM_INPUT]: inputRequired.elicit({
            message: `${request.summary}\n\nTo go ahead, type: ${request.typeToConfirm}`,
            requestedSchema: ConfirmForm,
          }),
        },
        requestState: await sealConfirmation(tenant, request, ctx),
      });
    }
    // A retry. The state is checked first, so nothing about the answer is trusted until the seal holds.
    if (typeof state !== "string") return refuse(REFUSED.missing);
    const sealed = await verify(state, binding, ctx);
    if (!sealed) return refuse(REFUSED.invalid);
    if (answer.kind !== "elicit" || answer.action !== "accept") return refuse(REFUSED.declined);
    const parsed = ConfirmForm.safeParse(answer.content);
    if (!parsed.success || parsed.data.typed.trim() === "") return refuse(REFUSED.declined);
    if (!matches(parsed.data.typed, request.typeToConfirm)) return refuse(REFUSED.mismatch(request.typeToConfirm));
    return (await useOnce(tenant, sealed)) ? null : refuse(REFUSED.used);
  } catch (error) {
    // A missing or short CONFIRMATION_KEY, or UserState unreachable: refuse, never go ahead unconfirmed.
    if (error instanceof ConfirmationKeyMissing) {
      console.error({ event: "confirm.misconfigured", tool: request.tool, problem: "CONFIRMATION_KEY missing or shorter than 32 bytes" });
      return refuse(REFUSED.misconfigured);
    }
    logSafely(`${request.tool} confirmation couldn't be checked`, error);
    return refuse(REFUSED.unavailable);
  }
}

/** Whether `state` is one sealConfirmation made for this person, tool and arguments, and is still fresh. */
export async function openSealed(
  tenant: Pick<TenantContext, "orgId" | "userId">,
  request: Pick<ConfirmationRequest, "tool" | "args">,
  state: string,
  ctx: ServerContext,
): Promise<boolean> {
  return (await verify(state, confirmationBinding(tenant, request.tool, request.args), ctx)) !== null;
}

/**
 * The codec's verdict: the sealed payload, or null when the state is
 * malformed, its MAC is wrong (it was changed), it has expired, or it was
 * bound to anything else (another company, user, tool or arguments). The
 * codec says which, but the person gets one message: telling a caller which
 * check failed only helps someone trying to forge one.
 */
async function verify(state: string, binding: string, ctx: ServerContext): Promise<SealedConfirmation | null> {
  try {
    const sealed = await codecFor(binding).verify(state, ctx);
    return typeof sealed?.nonce === "string" ? sealed : null;
  } catch (error) {
    if (error instanceof RangeError || error instanceof ConfirmationKeyMissing) throw error; // the key itself is wrong: ours to fix, not the caller's
    console.warn({ event: "confirm.refused", reason: error instanceof Error ? error.message : "unknown" });
    return null;
  }
}

/**
 * Marks the confirmation as used, in the person's own UserState object, and
 * says whether it was still unused. The spec's checks stop a confirmation
 * moving to another user or call, but not the same user sending it twice
 * within its 5 minutes, which would repeat the action.
 */
async function useOnce(tenant: TenantContext, sealed: SealedConfirmation): Promise<boolean> {
  const until = Date.now() + CONFIRMATION_TTL_SECONDS * 1000;
  return userState(tenant).useConfirmation(tenantEnvelope(tenant), sealed.nonce, until);
}
