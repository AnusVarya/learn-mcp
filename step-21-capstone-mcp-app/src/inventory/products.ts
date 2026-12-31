import * as z from "zod";
import { type Db, forTenant } from "../db/client";
import type { TenantContext } from "../tenant/context";
import { contains, findProduct, Sku } from "./common";

export const Product = z.object({
  sku: z.string(),
  name: z.string(),
  category: z.string(),
  unit: z.string(),
  reorder_point: z.number().int(),
  reorder_quantity: z.number().int(),
  archived: z.boolean(),
  on_hand: z.number().int(),
  on_order: z.number().int(),
  low: z.boolean().describe("True when stock on hand is at or below the reorder point."),
});
export type Product = z.infer<typeof Product>;

export const ProductDetail = Product.extend({
  suppliers: z.array(
    z.object({
      supplier: z.string(),
      supplier_sku: z.string().nullable(),
      unit_cost: z.number(),
      min_order_quantity: z.number().int(),
      preferred: z.boolean(),
    }),
  ),
});

const SELECT_PRODUCTS = `
  SELECT p.sku, p.name, c.name AS category, p.unit, p.reorder_point, p.reorder_quantity, p.archived,
         s.on_hand, s.on_order, (s.on_hand <= p.reorder_point) AS low
  FROM products p
  JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
  JOIN stock_levels s ON s.org_id = p.org_id AND s.product_id = p.product_id
  WHERE p.org_id = $1`;

export type ProductFilter = {
  query?: string;
  category?: string;
  low_only?: boolean;
  include_archived?: boolean;
  limit: number;
  /** The SKU the last page ended with. */
  cursor?: string;
};

/** Products with their stock, by SKU, one page at a time. */
export function listProducts(ctx: TenantContext, filter: ProductFilter): Promise<{ products: Product[]; next_cursor: string | null }> {
  return forTenant(ctx, async (db) => {
    const { rows } = await db.query<Product>(
      `${SELECT_PRODUCTS}
         AND ($2::text IS NULL OR p.sku ILIKE $2 OR p.name ILIKE $2)
         AND ($3::text IS NULL OR lower(c.name) = lower($3))
         AND (NOT $4::boolean OR s.on_hand <= p.reorder_point)
         AND ($5::boolean OR NOT p.archived)
         AND ($6::text IS NULL OR p.sku > $6)
       ORDER BY p.sku
       LIMIT $7`,
      [
        ctx.orgId,
        filter.query ? contains(filter.query) : null,
        filter.category ?? null,
        filter.low_only === true,
        filter.include_archived === true,
        filter.cursor ?? null,
        filter.limit + 1,
      ],
    );
    const products = rows.slice(0, filter.limit);
    return { products, next_cursor: rows.length > filter.limit ? products.at(-1)!.sku : null };
  });
}

async function readProduct(db: Db, orgId: string, sku: string): Promise<z.infer<typeof ProductDetail>> {
  const found = await findProduct(db, orgId, sku);
  const { rows } = await db.query<Product>(`${SELECT_PRODUCTS} AND p.sku = $2`, [orgId, sku]);
  const suppliers = await db.query<z.infer<typeof ProductDetail>["suppliers"][number]>(
    `SELECT s.name AS supplier, sp.supplier_sku, sp.unit_cost::float8 AS unit_cost, sp.min_order_quantity, sp.preferred
     FROM supplier_products sp
     JOIN suppliers s ON s.org_id = sp.org_id AND s.supplier_id = sp.supplier_id
     WHERE sp.org_id = $1 AND sp.product_id = $2
     ORDER BY sp.preferred DESC, sp.unit_cost, s.name`,
    [orgId, found.product_id],
  );
  return { ...rows[0]!, suppliers: suppliers.rows };
}

export const getProduct = (ctx: TenantContext, sku: string) => forTenant(ctx, (db) => readProduct(db, ctx.orgId, sku));

async function categoryId(db: Db, orgId: string, name: string): Promise<string> {
  await db.query("INSERT INTO categories (org_id, name) VALUES ($1, $2) ON CONFLICT (org_id, lower(name)) DO NOTHING", [orgId, name]);
  const { rows } = await db.query<{ category_id: string }>(
    "SELECT category_id FROM categories WHERE org_id = $1 AND lower(name) = lower($2)",
    [orgId, name],
  );
  return rows[0]!.category_id;
}

export const NewProduct = z.strictObject({
  sku: Sku.describe("A new SKU, unique in the company, such as OIL-5L."),
  name: z.string().trim().min(1).max(120).describe("The product's name."),
  category: z.string().trim().min(1).max(60).describe("Its category. A new name creates the category."),
  unit: z.string().trim().min(1).max(20).describe("What one unit of stock is, such as bottle, bag or carton."),
  reorder_point: z.number().int().min(0).max(1_000_000).describe("Stock at or below this is low."),
  reorder_quantity: z.number().int().min(1).max(1_000_000).describe("How much to usually order."),
});

export function createProduct(ctx: TenantContext, p: z.infer<typeof NewProduct>) {
  return forTenant(
    ctx,
    async (db) => {
      await db.query(
        `INSERT INTO products (org_id, sku, name, category_id, unit, reorder_point, reorder_quantity)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [ctx.orgId, p.sku, p.name, await categoryId(db, ctx.orgId, p.category), p.unit, p.reorder_point, p.reorder_quantity],
      );
      return readProduct(db, ctx.orgId, p.sku);
    },
    { write: true },
  );
}

export type ProductChange = Partial<Omit<z.infer<typeof NewProduct>, "sku">> & { archived?: boolean };

export function updateProduct(ctx: TenantContext, sku: string, change: ProductChange) {
  return forTenant(
    ctx,
    async (db) => {
      const found = await findProduct(db, ctx.orgId, sku, { lock: true });
      const category = change.category === undefined ? null : await categoryId(db, ctx.orgId, change.category);
      await db.query(
        `UPDATE products SET name = coalesce($3, name), category_id = coalesce($4, category_id), unit = coalesce($5, unit),
                reorder_point = coalesce($6, reorder_point), reorder_quantity = coalesce($7, reorder_quantity),
                archived = coalesce($8, archived)
         WHERE org_id = $1 AND product_id = $2`,
        [
          ctx.orgId,
          found.product_id,
          change.name ?? null,
          category,
          change.unit ?? null,
          change.reorder_point ?? null,
          change.reorder_quantity ?? null,
          change.archived ?? null,
        ],
      );
      return readProduct(db, ctx.orgId, sku);
    },
    { write: true },
  );
}
