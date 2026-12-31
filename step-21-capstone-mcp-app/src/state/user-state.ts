import { DurableObject } from "cloudflare:workers";
import { TenantEnvelope, tenantObjectName } from "../tenant/keys";
import { WRITE_LIMIT, WRITE_WINDOW_MS, type WriteSlot } from "./rate-limit";

// One UserState object per person per company, named org:<orgId>:user:<userId>
// (src/state/user-state-stub.ts is the only place that picks the object).
// It holds two small things that must be strongly consistent: the person's
// write-limit counter and the confirmations they've already used. No business
// data: that lives in Neon.
//
// Storage is SQLite-backed, used through the synchronous ctx.storage.kv API: a
// read, check and write with no `await` between them run as one step.

/** Whose object this is: the verified company and person, recorded on first use. */
export type Owner = { orgId: string; userId: string };

const OWNER_KEY = "owner";
const WRITES_KEY = "writes";
/** Confirmations already used (src/confirm/confirm.ts), each with when it expires. */
const CONFIRMATIONS_KEY = "confirmations_used";

/**
 * The result of the owner check. A refusal is returned, not thrown: an error
 * thrown inside a Durable Object travels back over RPC as an exception, and a
 * plain result is easier for a tool to turn into a clear message.
 */
export type OwnerCheck = { ok: true; owner: Owner } | { ok: false; reason: string };

// Never expected: the name and the check come from the same verified IDs.
const NOT_YOURS = "This state belongs to another user or company.";

export class UserState extends DurableObject<Env> {
  /**
   * Checks that this object belongs to the caller and returns its owner.
   * Every method that touches the user's state calls this first.
   *
   * The name is already built from the verified IDs, so this is a second
   * guard (defence in depth): if a future change ever reached an object by
   * the wrong name, the call is refused instead of reading someone else's
   * state. The envelope is parsed again because RPC arguments cross a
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
   * Marks a confirmation as used, and says whether it was unused
   * until now (src/confirm/confirm.ts). A confirmation is sealed for one
   * company, user, tool and set of arguments, but the seal alone can't stop
   * the same person sending it twice within its 5 minutes, which would
   * repeat the action. So it's used once.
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

  /**
   * Runs when the alarm set by useConfirmation comes due. Alarms are delivered
   * at least once, so it decides from what's stored now: while a write time or
   * a used confirmation still counts, come back later; otherwise delete the
   * object's storage, so an idle user costs nothing.
   */
  async alarm(): Promise<void> {
    const now = Date.now();
    const writes = this.ctx.storage.kv.get<number[]>(WRITES_KEY);
    const recent = (Array.isArray(writes) ? writes : []).filter((at) => typeof at === "number" && at > now - WRITE_WINDOW_MS);
    if (recent.length > 0) {
      await this.ctx.storage.setAlarm(Math.max(...recent) + WRITE_WINDOW_MS);
      return;
    }
    // Used confirmations must be remembered until they expire, or a replay
    // right after this alarm would find nothing and be accepted.
    const confirmations = Object.values(this.readConfirmations(now));
    if (confirmations.length > 0) {
      await this.ctx.storage.setAlarm(Math.max(...confirmations));
      return;
    }
    await this.ctx.storage.deleteAll();
  }
}
