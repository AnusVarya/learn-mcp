import { DurableObject } from "cloudflare:workers";
import { TenantEnvelope, tenantObjectName } from "../tenant/keys";
import {
  type BeginSubmitResult,
  type ClearResult,
  Draft,
  DraftChange,
  DRAFT_TTL_MS,
  type DraftResult,
  type LastOrder,
  MAX_DRAFT_LINES,
  MAX_DRAFT_QUANTITY,
  SUBMIT_LOCK_MS,
  type ViewResult,
} from "./draft";
import { WRITE_LIMIT, WRITE_WINDOW_MS, type WriteSlot } from "./rate-limit";

// One UserState object per person per company, named org:<orgId>:user:<userId>
// (src/state/user-state-stub.ts is the only place that picks the object).
// It will hold that person's draft order and rate-limit counter (later
// instructions in step 11). It's small, strongly consistent state, not a
// business database: orders still go to Neon.
//
// The MCP server doesn't live here. /mcp stays the stateless createMcpHandler
// in src/mcp-handler.ts, and tools call this object the way they call Neon or
// KV. Nothing about an MCP connection or session is stored.
//
// Storage is SQLite-backed (the Free plan allows only that), used through the
// synchronous ctx.storage.kv API: a read, check and write with no `await`
// between them run as one step, so two calls at once can't interleave.

/** Whose object this is: the verified company and person, recorded on first use. */
export type Owner = { orgId: string; userId: string };

const OWNER_KEY = "owner";
const DRAFT_KEY = "draft";
const LAST_ORDER_KEY = "last_order";
const WRITES_KEY = "writes";

/**
 * The result of the owner check. A refusal is returned, not thrown: an error
 * thrown inside a Durable Object travels back over RPC as an exception, and a
 * plain result is easier for a tool to turn into a clear message.
 */
export type OwnerCheck = { ok: true; owner: Owner } | { ok: false; reason: string };

// Never expected: the name and the check come from the same verified IDs.
const NOT_YOURS = "This state belongs to another user or company.";

const BEING_SUBMITTED =
  "This draft is being submitted right now, so it can't change. Wait a few seconds, then call view_draft: " +
  "an empty draft means the order was created.";

export class UserState extends DurableObject<Env> {
  /**
   * Checks that this object belongs to the caller and returns its owner.
   * Every method that touches the user's state calls this first.
   *
   * The name is already built from the verified IDs, so this is a second
   * guard (defence in depth): if a future change ever reached an object by
   * the wrong name, the call is refused instead of reading someone else's
   * draft. The envelope is parsed again because RPC arguments cross a
   * boundary, and only the company and person are trusted, never a role.
   */
  owner(envelope: TenantEnvelope): OwnerCheck {
    const caller = TenantEnvelope.parse(envelope);
    const expectedName = tenantObjectName(caller);
    // getByName objects know their own name. Check it when it's there.
    if (this.ctx.id.name !== undefined && this.ctx.id.name !== expectedName) {
      return { ok: false, reason: NOT_YOURS };
    }

    const stored = this.ctx.storage.kv.get<Owner>(OWNER_KEY);
    if (stored === undefined) {
      const owner: Owner = { orgId: caller.orgId, userId: caller.userId };
      this.ctx.storage.kv.put(OWNER_KEY, owner);
      return { ok: true, owner };
    }
    if (stored.orgId !== caller.orgId || stored.userId !== caller.userId) {
      return { ok: false, reason: NOT_YOURS };
    }
    return { ok: true, owner: stored };
  }

  /**
   * Takes one write slot, or says how long until one frees up. Called at the
   * start of every write tool (src/tools/rate-limit.ts). The read, the count
   * and the write have no `await` between them, so calls that arrive at the
   * same moment run one after another here, and exactly WRITE_LIMIT of them
   * get a slot.
   */
  takeWriteSlot(envelope: TenantEnvelope): WriteSlot {
    const check = this.owner(envelope);
    if (!check.ok) return { ok: false, reason: check.reason };
    const now = Date.now();
    const stored = this.ctx.storage.kv.get<number[]>(WRITES_KEY);
    // Keep only the calls inside the window (a bad stored value counts as none).
    const recent = (Array.isArray(stored) ? stored : []).filter((at) => typeof at === "number" && at > now - WRITE_WINDOW_MS);
    if (recent.length >= WRITE_LIMIT) {
      // A slot frees up when the oldest call in the window leaves it.
      const oldest = Math.min(...recent);
      this.ctx.storage.kv.put(WRITES_KEY, recent); // drop the expired ones; a refused call isn't counted
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((oldest + WRITE_WINDOW_MS - now) / 1000)) };
    }
    recent.push(now);
    this.ctx.storage.kv.put(WRITES_KEY, recent);
    return { ok: true, remaining: WRITE_LIMIT - recent.length };
  }

  // The draft. Each method checks the owner first, then reads, changes and
  // writes with the synchronous storage API and no `await` in between, so it
  // runs as one step even when calls arrive at the same moment. None of them
  // talks to Neon: outside I/O would let other calls run in the middle (the
  // submit_draft tool does the Neon write in the Worker, between
  // beginSubmit and finishSubmit).

  /** Adds lines (quantities of a product already there add up) and sets the customer or date if given. */
  async addToDraft(envelope: TenantEnvelope, change: DraftChange): Promise<DraftResult> {
    const check = this.owner(envelope);
    if (!check.ok) return check;
    const parsed = DraftChange.safeParse(change);
    if (!parsed.success) return { ok: false, reason: `The change isn't valid: ${parsed.error.issues[0]?.message ?? "invalid"}.` };

    const now = Date.now();
    const draft = this.readDraft(now) ?? { customer: null, order_date: null, lines: [], updatedAt: now, submitting: null };
    if (draft.submitting) return { ok: false, reason: BEING_SUBMITTED };

    // Work on a copy, so a refused change leaves the draft exactly as it was.
    const lines = draft.lines.map((line) => ({ ...line }));
    for (const line of parsed.data.lines) {
      const same = lines.find((l) => l.product.toLowerCase() === line.product.toLowerCase());
      if (same) {
        if (same.quantity + line.quantity > MAX_DRAFT_QUANTITY) {
          return {
            ok: false,
            reason: `'${same.product}' would reach ${same.quantity + line.quantity} units, over the limit of ${MAX_DRAFT_QUANTITY} per product. Nothing was changed.`,
          };
        }
        same.quantity += line.quantity;
      } else {
        if (lines.length >= MAX_DRAFT_LINES) {
          return { ok: false, reason: `A draft can hold at most ${MAX_DRAFT_LINES} products. Nothing was changed.` };
        }
        lines.push({ ...line });
      }
    }

    const next: Draft = {
      customer: parsed.data.customer ?? draft.customer,
      order_date: parsed.data.order_date ?? draft.order_date,
      lines,
      updatedAt: now,
      submitting: null,
    };
    this.ctx.storage.kv.put(DRAFT_KEY, next);
    // The draft is saved above, before any `await`. Now (re)schedule the
    // cleanup for 24 hours after this change. An object has one alarm, and
    // setting it again replaces the old time, so every change pushes it back.
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { ok: true, draft: next };
  }

  /** The draft as it is (or null), and the order the last draft became. */
  viewDraft(envelope: TenantEnvelope): ViewResult {
    const check = this.owner(envelope);
    if (!check.ok) return check;
    return { ok: true, draft: this.readDraft(Date.now()), lastOrder: this.ctx.storage.kv.get<LastOrder>(LAST_ORDER_KEY) ?? null };
  }

  /** Throws the draft away. Clearing an empty draft is fine (and says so). */
  clearDraft(envelope: TenantEnvelope): ClearResult {
    const check = this.owner(envelope);
    if (!check.ok) return check;
    const draft = this.readDraft(Date.now());
    if (draft?.submitting) return { ok: false, reason: BEING_SUBMITTED };
    return { ok: true, cleared: this.ctx.storage.kv.delete(DRAFT_KEY) };
  }

  /**
   * Starts a submit: checks the draft can become an order and locks it, so a
   * second submit_draft at the same time is refused instead of creating a
   * second order. Returns the draft to submit and the token that ends the lock.
   */
  beginSubmit(envelope: TenantEnvelope): BeginSubmitResult {
    const check = this.owner(envelope);
    if (!check.ok) return check;
    const now = Date.now();
    const draft = this.readDraft(now);
    if (!draft || draft.lines.length === 0) {
      const last = this.ctx.storage.kv.get<LastOrder>(LAST_ORDER_KEY);
      return {
        ok: false,
        reason:
          "There's no draft order to submit. Add products with add_to_draft first." +
          (last ? ` The last draft became order ${last.orderId}; don't submit it again.` : ""),
      };
    }
    if (draft.submitting) return { ok: false, reason: BEING_SUBMITTED };
    if (!draft.customer) {
      return { ok: false, reason: "The draft has no customer yet. Call add_to_draft with the customer's exact name or email, then submit again." };
    }

    const token = crypto.randomUUID();
    const locked: Draft = { ...draft, submitting: { token, until: now + SUBMIT_LOCK_MS } };
    this.ctx.storage.kv.put(DRAFT_KEY, locked);
    return { ok: true, token, draft: locked };
  }

  /** The order is saved in Neon: clear the draft and remember which order it became. */
  finishSubmit(envelope: TenantEnvelope, token: string, orderId: string): ClearResult {
    const check = this.owner(envelope);
    if (!check.ok) return check;
    // Remembered even if the lock has expired, because the order exists.
    this.ctx.storage.kv.put<LastOrder>(LAST_ORDER_KEY, { orderId, at: Date.now() });
    const draft = this.readDraft(Date.now());
    // Only the submit that holds the lock clears the draft: if it expired and
    // the user changed the draft since, that newer draft is kept.
    if (draft?.submitting?.token !== token) return { ok: true, cleared: false };
    return { ok: true, cleared: this.ctx.storage.kv.delete(DRAFT_KEY) };
  }

  /** The order wasn't created (refused or failed): unlock the draft and keep it as it was. */
  abortSubmit(envelope: TenantEnvelope, token: string): ClearResult {
    const check = this.owner(envelope);
    if (!check.ok) return check;
    const draft = this.readDraft(Date.now());
    if (draft?.submitting?.token !== token) return { ok: true, cleared: false };
    this.ctx.storage.kv.put(DRAFT_KEY, { ...draft, submitting: null });
    return { ok: true, cleared: false };
  }

  /**
   * Runs when the alarm set by addToDraft comes due, even if no request has
   * arrived for a day: Cloudflare starts the object (running the constructor
   * again, with storage as it was) just to call this.
   *
   * Alarms are delivered at least once and retried if this throws, so it
   * decides from what's stored now, never from why it was set, and is safe
   * to run twice: a draft changed since is kept and the alarm moved to its
   * new time; a draft being submitted is checked again after the lock; and a
   * draft untouched for 24 hours is cleared. Then, if nothing is left that
   * still matters, the object's storage is deleted, so an idle user costs
   * nothing.
   */
  async alarm(): Promise<void> {
    const now = Date.now();
    const draft = this.readDraft(now);
    if (draft) {
      if (draft.submitting) {
        // submit_draft is creating the order right now: look again once its lock ends.
        await this.ctx.storage.setAlarm(draft.submitting.until + 1000);
        return;
      }
      const due = draft.updatedAt + DRAFT_TTL_MS;
      if (due > now) {
        // Changed since this alarm was set (or it fired early): come back at the new time.
        await this.ctx.storage.setAlarm(due);
        return;
      }
      this.ctx.storage.kv.delete(DRAFT_KEY);
    }

    // No draft any more. Recent write times still count towards the rate
    // limit, so keep them and come back when they've left the window.
    const writes = this.ctx.storage.kv.get<number[]>(WRITES_KEY);
    const recent = (Array.isArray(writes) ? writes : []).filter((at) => typeof at === "number" && at > now - WRITE_WINDOW_MS);
    if (recent.length > 0) {
      await this.ctx.storage.setAlarm(Math.max(...recent) + WRITE_WINDOW_MS);
      return;
    }
    // Nothing left: forget the owner, the last order and the old write times.
    // deleteAll() removes the stored data; the next call starts afresh and
    // records the owner again.
    await this.ctx.storage.deleteAll();
  }

  /** The stored draft, parsed, with an expired submit lock removed (a submit that crashed). */
  private readDraft(now: number): Draft | null {
    const stored = this.ctx.storage.kv.get(DRAFT_KEY);
    if (stored === undefined) return null;
    const parsed = Draft.safeParse(stored);
    if (!parsed.success) {
      // Never expected: only this class writes the draft. Drop it rather than act on it.
      this.ctx.storage.kv.delete(DRAFT_KEY);
      return null;
    }
    const draft = parsed.data;
    if (draft.submitting && draft.submitting.until <= now) {
      const unlocked = { ...draft, submitting: null };
      this.ctx.storage.kv.put(DRAFT_KEY, unlocked);
      return unlocked;
    }
    return draft;
  }
}
