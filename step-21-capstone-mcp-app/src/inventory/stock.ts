import * as z from "zod";
import { type Db, forTenant } from "../db/client";
import type { TenantContext } from "../tenant/context";
import { findProduct, stockOf } from "./common";
import { Refusal } from "./refusal";

export const StockChange = z.object({
  sku: z.string(),
  name: z.string(),
  change: z.number().int().describe("What this added to stock (negative for stock going out)."),
  on_hand: z.number().int().describe("Stock on hand now."),
  already_recorded: z.boolean().describe("True when this request_key had been recorded before, so nothing changed."),
});
export type StockChange = z.infer<typeof StockChange>;

/** A count that differs from the records by more than this many units needs the person's confirmation. */
export const LARGE_ADJUSTMENT = 10;

type Recorded = { kind: string; quantity: number };

async function recorded(db: Db, orgId: string, requestKey: string, productId: string): Promise<Recorded | undefined> {
  const { rows } = await db.query<Recorded>(
    "SELECT kind, quantity FROM stock_movements WHERE org_id = $1 AND request_key = $2 AND product_id = $3",
    [orgId, requestKey, productId],
  );
  return rows[0];
}

const insert = (db: Db, ctx: TenantContext, productId: string, kind: string, quantity: number, reason: string, key: string) =>
  db.query(
    `INSERT INTO stock_movements (org_id, product_id, kind, quantity, reason, request_key, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [ctx.orgId, productId, kind, quantity, reason, key, ctx.userId],
  );

const REUSED = "That request_key was already used for a different movement. For a new action, send a new request_key.";

/** Stock coming in (receipt) or going out (issue), outside a purchase order. */
export function recordMovement(
  ctx: TenantContext,
  input: { sku: string; kind: "receipt" | "issue"; quantity: number; reason: string; request_key: string },
): Promise<StockChange> {
  return forTenant(
    ctx,
    async (db) => {
      // Locked first, so a second movement of this product waits for this one.
      const product = await findProduct(db, ctx.orgId, input.sku, { lock: true });
      const change = input.kind === "issue" ? -input.quantity : input.quantity;
      const before = await recorded(db, ctx.orgId, input.request_key, product.product_id);
      const { on_hand } = await stockOf(db, ctx.orgId, product.product_id);
      if (before) {
        if (before.kind !== input.kind || before.quantity !== change) throw new Refusal(REUSED);
        return { sku: product.sku, name: product.name, change, on_hand, already_recorded: true };
      }
      if (on_hand + change < 0) {
        throw new Refusal(
          `Only ${on_hand} of ${product.sku} are on hand, so ${input.quantity} can't go out. ` +
            "If the shelf holds more than the records say, record a count with record_stock_count first.",
        );
      }
      await insert(db, ctx, product.product_id, input.kind, change, input.reason, input.request_key);
      return { sku: product.sku, name: product.name, change, on_hand: on_hand + change, already_recorded: false };
    },
    { write: true },
  );
}

/** What a count would change, without changing anything. */
export function previewCount(ctx: TenantContext, sku: string, counted: number, requestKey: string) {
  return forTenant(ctx, async (db) => {
    const product = await findProduct(db, ctx.orgId, sku);
    const { on_hand } = await stockOf(db, ctx.orgId, product.product_id);
    const done = (await recorded(db, ctx.orgId, requestKey, product.product_id)) !== undefined;
    return { on_hand, difference: counted - on_hand, done };
  });
}

/** Sets stock to what was counted on the shelf, by adding the difference as an adjustment. */
export function recordCount(
  ctx: TenantContext,
  input: { sku: string; counted: number; note?: string; request_key: string },
): Promise<StockChange> {
  return forTenant(
    ctx,
    async (db) => {
      const product = await findProduct(db, ctx.orgId, input.sku, { lock: true });
      const before = await recorded(db, ctx.orgId, input.request_key, product.product_id);
      const { on_hand } = await stockOf(db, ctx.orgId, product.product_id);
      if (before) {
        if (before.kind !== "adjustment") throw new Refusal(REUSED);
        return { sku: product.sku, name: product.name, change: before.quantity, on_hand, already_recorded: true };
      }
      const change = input.counted - on_hand;
      await insert(db, ctx, product.product_id, "adjustment", change, input.note ?? "Stock count", input.request_key);
      return { sku: product.sku, name: product.name, change, on_hand: input.counted, already_recorded: false };
    },
    { write: true },
  );
}
