import { DurableObject } from "cloudflare:workers";
import { companyObjectName } from "../tenant/keys";

// One UsageMeter per company, named org:<orgId> (src/usage/meter-stub.ts): the
// units its members have used in each calendar month (UTC). A Durable Object
// handles one call at a time, and nothing here awaits between the read and the
// write, so two calls at once can't both take the last unit.

export class UsageMeter extends DurableObject<Env> {
  private key(orgId: string, month: string): string {
    // A second guard: the object must be the caller's company's own.
    if (this.ctx.id.name !== undefined && this.ctx.id.name !== companyObjectName({ orgId })) {
      throw new Error("This usage meter belongs to another company.");
    }
    return `used:${month}`;
  }

  /** Takes `units` if they fit under `limit`. */
  charge(orgId: string, month: string, units: number, limit: number): { ok: boolean; used: number } {
    const key = this.key(orgId, month);
    const used = this.ctx.storage.kv.get<number>(key) ?? 0;
    if (used + units > limit) return { ok: false, used };
    this.ctx.storage.kv.put(key, used + units);
    return { ok: true, used: used + units };
  }

  /** Gives units back for a call that did nothing. */
  refund(orgId: string, month: string, units: number): void {
    const key = this.key(orgId, month);
    this.ctx.storage.kv.put(key, Math.max(0, (this.ctx.storage.kv.get<number>(key) ?? 0) - units));
  }

  used(orgId: string, month: string): number {
    return this.ctx.storage.kv.get<number>(this.key(orgId, month)) ?? 0;
  }
}
