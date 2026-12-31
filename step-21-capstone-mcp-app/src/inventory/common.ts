import * as z from "zod";
import type { Db } from "../db/client";
import { Refusal } from "./refusal";

export const Sku = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9._-]{0,39}$/, "A SKU is up to 40 letters, digits, dots, dashes or underscores.")
  .max(40)
  .describe("The product's SKU, such as OIL-5L. find_products gives it.");

export const SupplierName = z.string().trim().min(1).max(120).describe("The supplier's exact name. list_suppliers gives it.");

export const RequestKey = z
  .string()
  .trim()
  .min(8)
  .max(64)
  .describe("A new random value for each new action, such as a UUID. Send the same one again only to retry the same action.");

export const PoNumber = z.number().int().min(1).max(1_000_000).describe("The purchase order's number.");

export const Quantity = z.number().int().min(1).max(1_000_000);

/**
 * A text-matching pattern for ILIKE, with the caller's own % and _ taken
 * literally.
 */
export const contains = (text: string) => `%${text.replace(/[\\%_]/g, "\\$&")}%`;

/** One product by SKU. `lock` holds its row until the transaction ends, so two stock changes can't cross. */
export async function findProduct(db: Db, orgId: string, sku: string, { lock = false } = {}) {
  const { rows } = await db.query<{ product_id: string; sku: string; name: string; unit: string; archived: boolean }>(
    `SELECT product_id, sku, name, unit, archived FROM products WHERE org_id = $1 AND sku = $2${lock ? " FOR UPDATE" : ""}`,
    [orgId, sku],
  );
  if (!rows[0]) throw new Refusal(`There's no product with SKU ${sku}. Use find_products to get the right SKU.`);
  return rows[0];
}

export async function findSupplier(db: Db, orgId: string, name: string) {
  const { rows } = await db.query<{ supplier_id: string; name: string; lead_time_days: number }>(
    "SELECT supplier_id, name, lead_time_days FROM suppliers WHERE org_id = $1 AND lower(name) = lower($2)",
    [orgId, name],
  );
  if (!rows[0]) throw new Refusal("There's no supplier with that name. Use list_suppliers to get the exact name.");
  return rows[0];
}

export async function stockOf(db: Db, orgId: string, productId: string) {
  const { rows } = await db.query<{ on_hand: number; on_order: number }>(
    "SELECT on_hand, on_order FROM stock_levels WHERE org_id = $1 AND product_id = $2",
    [orgId, productId],
  );
  return rows[0] ?? { on_hand: 0, on_order: 0 };
}
