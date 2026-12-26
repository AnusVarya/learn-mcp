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
import { isWanted, type SalesEvent } from "../events/definitions";
import { WRITE_LIMIT, WRITE_WINDOW_MS, type WriteSlot } from "./rate-limit";
import {
  type Delivery,
  type Due,
  MAX_PENDING,
  MAX_SUBSCRIPTIONS,
  NewSubscription,
  SECRET_OVERLAP_MS,
  SENDING_MS,
  settledUpTo,
  type SubscribeResult,
  type Subscription,
} from "./subscriptions";

// One UserState object per person per company, named org:<orgId>:user:<userId>
// (src/state/user-state-stub.ts is the only place that picks the object).
// It holds that person's draft order, their rate-limit counter and, from step
// 15, their event subscriptions. It's small, strongly consistent state, not a
// business database: orders and events still go to Neon.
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
/** Step 16: confirmations already used (src/confirm/confirm.ts), each with when it expires. */
const CONFIRMATIONS_KEY = "confirmations_used";
const SUBSCRIPTION_PREFIX = "subscription:";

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

  /**
   * Step 16: marks a confirmation as used, and says whether it was unused
   * until now (src/confirm/confirm.ts). A confirmation is sealed for one
   * company, user, tool and set of arguments, but the seal alone can't stop
   * the same person sending it twice within its 5 minutes, which for
   * bulk_import_orders would import the same orders twice. So it's used once.
   *
   * The check and the write have no `await` between them, so two retries
   * arriving together can't both get `true`. Entries are kept until they
   * expire (after which the seal refuses them anyway), and the alarm won't
   * clear this object's storage while any is still live.
   */
  async useConfirmation(envelope: TenantEnvelope, nonce: string, until: number): Promise<boolean> {
    const check = this.owner(envelope);
    if (!check.ok) return false;
    const now = Date.now();
    const used = this.readConfirmations(now);
    const fresh = !Object.hasOwn(used, nonce);
    if (fresh) used[nonce] = until;
    this.ctx.storage.kv.put(CONFIRMATIONS_KEY, used);
    if (fresh && (await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(until);
    return fresh;
  }

  /** The confirmations used and not yet expired, by nonce (a bad stored value counts as none). */
  private readConfirmations(now: number): Record<string, number> {
    const stored = this.ctx.storage.kv.get<Record<string, number>>(CONFIRMATIONS_KEY);
    const entries = stored !== null && typeof stored === "object" ? Object.entries(stored) : [];
    return Object.fromEntries(entries.filter(([, until]) => typeof until === "number" && until > now));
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

  // Event subscriptions (step 15). The methods the events consumer calls use
  // subscriptionsOf, not owner(): it asks every member of a company, and owner()
  // would leave something stored in the object of each one who never subscribed.

  /** Adds a subscription, or renews the one with the same ID, which keeps its place. */
  async subscribe(envelope: TenantEnvelope, input: NewSubscription): Promise<SubscribeResult> {
    const check = this.owner(envelope);
    if (!check.ok) return check;
    const { start, ...wanted } = NewSubscription.parse(input);
    const now = Date.now();
    const all = this.readSubscriptions(now);
    const current = all.find((s) => s.id === wanted.id);
    if (!current && all.length >= MAX_SUBSCRIPTIONS) {
      return { ok: false, reason: `Each person can have at most ${MAX_SUBSCRIPTIONS} subscriptions in a company. Unsubscribe from one first.` };
    }
    let next: Subscription = { ...wanted, oldSecret: null, seen: start, pending: [] };
    if (current) {
      const changed = current.secret !== wanted.secret;
      const oldSecret = changed ? { secret: current.secret, until: now + SECRET_OVERLAP_MS } : current.oldSecret;
      next = { ...wanted, oldSecret, seen: current.seen, pending: current.pending };
    }
    this.writeSubscription(next);
    // One alarm for everything here. If one is set, alarm() sees to this when it runs.
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(next.expiresAt);
    return { ok: true, cursor: settledUpTo(next) };
  }

  /** Removes a subscription. False if there's no such one. */
  unsubscribe(envelope: TenantEnvelope, id: string): boolean {
    return this.subscriptionsOf(envelope).some((s) => s.id === id) && this.ctx.storage.kv.delete(SUBSCRIPTION_PREFIX + id);
  }

  /** Removes them all, for someone who has left the company. */
  dropSubscriptions(envelope: TenantEnvelope): void {
    for (const { id } of this.subscriptionsOf(envelope)) this.ctx.storage.kv.delete(SUBSCRIPTION_PREFIX + id);
  }

  /** When this callback URL last passed its check, if a live subscription already uses it. */
  callbackVerifiedAt(envelope: TenantEnvelope, url: string): number | null {
    const times = this.subscriptionsOf(envelope).flatMap((s) => (s.url === url ? [s.verifiedAt] : []));
    return times.length === 0 ? null : Math.max(...times);
  }

  /** The last event that every subscription here has been offered, or null with no subscriptions. */
  oldestSeen(envelope: TenantEnvelope): number | null {
    const all = this.subscriptionsOf(envelope);
    return all.length === 0 ? null : Math.min(...all.map((s) => s.seen));
  }

  /**
   * Takes in a run of the company's events, oldest first, and returns
   * everything whose delivery still has to be queued. An event a subscription
   * has already been offered is skipped, which is what makes publishing twice harmless.
   */
  offer(envelope: TenantEnvelope, events: Array<SalesEvent & { seq: number }>): Due[] {
    const due: Due[] = [];
    for (const subscription of this.subscriptionsOf(envelope)) {
      for (const event of events) {
        if (event.seq <= subscription.seen) continue;
        // A gap means this subscription is newer than the consumer's list and
        // started further back. Wait for the publish that subscribing asked for.
        if (event.seq !== subscription.seen + 1) break;
        if (isWanted(event, subscription.name, subscription.filters)) {
          if (subscription.pending.length >= MAX_PENDING) break;
          subscription.pending.push({ seq: event.seq, webhookId: `msg_${crypto.randomUUID().replaceAll("-", "")}`, queued: false, sendingUntil: 0 });
        }
        subscription.seen = event.seq;
      }
      this.writeSubscription(subscription);
      due.push(...subscription.pending.filter((p) => !p.queued).map((p) => ({ subscriptionId: subscription.id, seq: p.seq })));
    }
    return due;
  }

  /** Records that these deliveries are in the queue, so the next offer doesn't return them again. */
  markQueued(envelope: TenantEnvelope, sent: Due[]): void {
    for (const subscription of this.subscriptionsOf(envelope)) {
      const seqs = new Set(sent.filter((d) => d.subscriptionId === subscription.id).map((d) => d.seq));
      if (seqs.size === 0) continue;
      for (const pending of subscription.pending) if (seqs.has(pending.seq)) pending.queued = true;
      this.writeSubscription(subscription);
    }
  }

  /**
   * Starts an attempt to send one event, and returns what's needed for it. Null
   * if it no longer has to be sent; "busy" if another attempt is under way.
   * Two publishes close together can queue the same delivery twice, and this
   * is what keeps both from being sent.
   */
  beginDelivery(envelope: TenantEnvelope, id: string, seq: number): Delivery | "busy" | null {
    const subscription = this.subscriptionsOf(envelope).find((s) => s.id === id);
    const pending = subscription?.pending.find((p) => p.seq === seq);
    if (!subscription || !pending) return null;
    const now = Date.now();
    if (pending.sendingUntil > now) return "busy";
    pending.sendingUntil = now + SENDING_MS;
    this.writeSubscription(subscription);
    const { url, secret, oldSecret, draft } = subscription;
    const secrets = oldSecret && oldSecret.until > now ? [secret, oldSecret.secret] : [secret];
    return { url, secrets, webhookId: pending.webhookId, draft, cursor: settledUpTo(subscription) };
  }

  /** The attempt failed and the event is still waiting, so another may start. */
  endAttempt(envelope: TenantEnvelope, id: string, seq: number): void {
    const subscription = this.subscriptionsOf(envelope).find((s) => s.id === id);
    const pending = subscription?.pending.find((p) => p.seq === seq);
    if (!subscription || !pending) return;
    pending.sendingUntil = 0;
    this.writeSubscription(subscription);
  }

  /** This event is done with: delivered, or given up on. Doing it twice changes nothing. */
  settle(envelope: TenantEnvelope, id: string, seq: number): void {
    const subscription = this.subscriptionsOf(envelope).find((s) => s.id === id);
    if (!subscription) return;
    this.writeSubscription({ ...subscription, pending: subscription.pending.filter((p) => p.seq !== seq) });
  }

  /**
   * Runs when the alarm set by addToDraft (or, from step 15, by subscribe) comes due, even if no request has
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
    // Subscriptions still running (step 15) must outlive an idle draft. Come
    // back when the next one ends; readSubscriptions has removed those that had.
    const subscriptions = this.readSubscriptions(now);
    if (subscriptions.length > 0) {
      await this.ctx.storage.setAlarm(Math.min(...subscriptions.map((s) => s.expiresAt)));
      return;
    }
    // Step 16: used confirmations must be remembered until they expire, or a
    // replay right after this alarm would find nothing and be accepted.
    const confirmations = Object.values(this.readConfirmations(now));
    if (confirmations.length > 0) {
      await this.ctx.storage.setAlarm(Math.max(...confirmations));
      return;
    }
    // Nothing left: forget the owner, the last order and the old write times.
    // deleteAll() removes the stored data; the next call starts afresh and
    // records the owner again.
    await this.ctx.storage.deleteAll();
  }

  /** The caller's live subscriptions: none if this object is empty or someone else's. Stores nothing. */
  private subscriptionsOf(envelope: TenantEnvelope): Subscription[] {
    const caller = TenantEnvelope.parse(envelope);
    const owner = this.ctx.storage.kv.get<Owner>(OWNER_KEY);
    if (owner?.orgId !== caller.orgId || owner.userId !== caller.userId) return [];
    return this.readSubscriptions(Date.now());
  }

  /** Every live subscription. One that has expired is removed, with its secret. */
  private readSubscriptions(now: number): Subscription[] {
    const live: Subscription[] = [];
    for (const [key, subscription] of [...this.ctx.storage.kv.list<Subscription>({ prefix: SUBSCRIPTION_PREFIX })]) {
      if (subscription.expiresAt > now) live.push(subscription);
      else this.ctx.storage.kv.delete(key);
    }
    return live;
  }

  private writeSubscription(subscription: Subscription): void {
    this.ctx.storage.kv.put(SUBSCRIPTION_PREFIX + subscription.id, subscription);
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
