import type { Db } from "../db/client";

// What the order form (open_order_form, widgets/order-form/) offers to pick
// from: the company's customers and products, with today's list prices.
// Read inside forTenant, so row-level security limits it to the company too.

export type FormCustomer = { name: string; email: string; city: string };
export type FormProduct = { name: string; category: string; list_price: number };

export type FormOptions = {
  customers: FormCustomer[];
  products: FormProduct[];
  /** True when the company has more than `limit` customers, and only the first are listed. */
  more_customers: boolean;
  more_products: boolean;
};

export async function orderFormOptions(db: Db, orgId: string, limit: number): Promise<FormOptions> {
  // One row past the limit tells us whether there are more, without counting.
  // Customers are ordered by name, then email, because names aren't unique
  // (emails are): the form tells two Gulshan Marts apart by city and email.
  const { rows: customers } = await db.query<FormCustomer>(
    `SELECT name, email, city FROM customers WHERE org_id = $1 ORDER BY lower(name), email LIMIT $2`,
    [orgId, limit + 1],
  );
  const { rows: products } = await db.query<FormProduct>(
    `SELECT p.name, c.name AS category, p.list_price::float8 AS list_price
     FROM products AS p
     JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1
     ORDER BY lower(c.name), lower(p.name)
     LIMIT $2`,
    [orgId, limit + 1],
  );
  return {
    customers: customers.slice(0, limit),
    products: products.slice(0, limit),
    more_customers: customers.length > limit,
    more_products: products.length > limit,
  };
}
