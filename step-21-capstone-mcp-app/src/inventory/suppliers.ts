import * as z from "zod";
import { type Db, forTenant } from "../db/client";
import type { TenantContext } from "../tenant/context";
import { contains, findProduct, findSupplier, Sku, SupplierName } from "./common";
import { Refusal } from "./refusal";

export const Supplier = z.object({
  name: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  lead_time_days: z.number().int(),
  payment_terms: z.string().nullable(),
  notes: z.string().nullable(),
  products: z.number().int().describe("How many products this supplier has a price for."),
});
export type Supplier = z.infer<typeof Supplier>;

const SELECT_SUPPLIERS = `
  SELECT s.name, s.email, s.phone, s.lead_time_days, s.payment_terms, s.notes,
         (SELECT count(*)::int FROM supplier_products sp WHERE sp.org_id = s.org_id AND sp.supplier_id = s.supplier_id) AS products
  FROM suppliers s
  WHERE s.org_id = $1`;

export function listSuppliers(ctx: TenantContext, filter: { query?: string; limit: number; cursor?: string }) {
  return forTenant(ctx, async (db) => {
    const { rows } = await db.query<Supplier>(
      `${SELECT_SUPPLIERS}
         AND ($2::text IS NULL OR s.name ILIKE $2)
         AND ($3::text IS NULL OR lower(s.name) > lower($3))
       ORDER BY lower(s.name)
       LIMIT $4`,
      [ctx.orgId, filter.query ? contains(filter.query) : null, filter.cursor ?? null, filter.limit + 1],
    );
    const suppliers = rows.slice(0, filter.limit);
    return { suppliers, next_cursor: rows.length > filter.limit ? suppliers.at(-1)!.name : null };
  });
}

async function readSupplier(db: Db, orgId: string, name: string): Promise<Supplier> {
  const { rows } = await db.query<Supplier>(`${SELECT_SUPPLIERS} AND lower(s.name) = lower($2)`, [orgId, name]);
  return rows[0]!;
}

export const NewSupplier = z.strictObject({
  name: z.string().trim().min(1).max(120).describe("The supplier's name, unique in the company."),
  email: z.email().max(254).optional().describe("Where orders are sent."),
  phone: z.string().trim().max(40).optional(),
  lead_time_days: z.number().int().min(0).max(365).describe("Days from ordering to delivery."),
  payment_terms: z.string().trim().max(200).optional().describe("Such as 'Net 30'."),
  notes: z.string().trim().max(1000).optional(),
});

export function createSupplier(ctx: TenantContext, s: z.infer<typeof NewSupplier>) {
  return forTenant(
    ctx,
    async (db) => {
      await db.query(
        `INSERT INTO suppliers (org_id, name, email, phone, lead_time_days, payment_terms, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [ctx.orgId, s.name, s.email ?? null, s.phone ?? null, s.lead_time_days, s.payment_terms ?? null, s.notes ?? null],
      );
      return readSupplier(db, ctx.orgId, s.name);
    },
    { write: true },
  );
}

export type SupplierChange = Partial<Omit<z.infer<typeof NewSupplier>, "name">> & { new_name?: string };

export function updateSupplier(ctx: TenantContext, name: string, change: SupplierChange) {
  return forTenant(
    ctx,
    async (db) => {
      const found = await findSupplier(db, ctx.orgId, name);
      await db.query(
        `UPDATE suppliers SET name = coalesce($3, name), email = coalesce($4, email), phone = coalesce($5, phone),
                lead_time_days = coalesce($6, lead_time_days), payment_terms = coalesce($7, payment_terms),
                notes = coalesce($8, notes)
         WHERE org_id = $1 AND supplier_id = $2`,
        [
          ctx.orgId,
          found.supplier_id,
          change.new_name ?? null,
          change.email ?? null,
          change.phone ?? null,
          change.lead_time_days ?? null,
          change.payment_terms ?? null,
          change.notes ?? null,
        ],
      );
      return readSupplier(db, ctx.orgId, change.new_name ?? found.name);
    },
    { write: true },
  );
}

export const SupplierPrice = z.strictObject({
  supplier: SupplierName,
  sku: Sku,
  unit_cost: z.number().min(0).max(1_000_000_000).multipleOf(0.01).describe("Price of one unit, in the company's currency."),
  supplier_sku: z.string().trim().max(60).optional().describe("The supplier's own code for the product."),
  min_order_quantity: z.number().int().min(1).max(1_000_000).optional().describe("The smallest quantity they accept."),
  preferred: z.boolean().optional().describe("True to make this the product's preferred supplier."),
});

export const SavedPrice = z.object({
  supplier: z.string(),
  sku: z.string(),
  unit_cost: z.number(),
  min_order_quantity: z.number().int(),
  preferred: z.boolean(),
});

export function setSupplierPrice(ctx: TenantContext, p: z.infer<typeof SupplierPrice>) {
  return forTenant(
    ctx,
    async (db): Promise<z.infer<typeof SavedPrice>> => {
      const supplier = await findSupplier(db, ctx.orgId, p.supplier);
      // Locked, so two changes of the preferred supplier can't cross.
      const product = await findProduct(db, ctx.orgId, p.sku, { lock: true });
      if (product.archived) throw new Refusal(`${product.sku} is archived. Un-archive it with update_product first.`);
      if (p.preferred === true) {
        await db.query("UPDATE supplier_products SET preferred = false WHERE org_id = $1 AND product_id = $2 AND preferred", [
          ctx.orgId,
          product.product_id,
        ]);
      }
      const { rows } = await db.query<{ unit_cost: number; min_order_quantity: number; preferred: boolean }>(
        `INSERT INTO supplier_products AS sp (org_id, supplier_id, product_id, supplier_sku, unit_cost, min_order_quantity, preferred)
         VALUES ($1, $2, $3, $4, $5, coalesce($6, 1), coalesce($7, false))
         ON CONFLICT (org_id, supplier_id, product_id) DO UPDATE SET
           supplier_sku = coalesce($4, sp.supplier_sku), unit_cost = $5,
           min_order_quantity = coalesce($6, sp.min_order_quantity), preferred = coalesce($7, sp.preferred)
         RETURNING unit_cost::float8 AS unit_cost, min_order_quantity, preferred`,
        [ctx.orgId, supplier.supplier_id, product.product_id, p.supplier_sku ?? null, p.unit_cost, p.min_order_quantity ?? null, p.preferred ?? null],
      );
      return { supplier: supplier.name, sku: product.sku, ...rows[0]! };
    },
    { write: true },
  );
}
