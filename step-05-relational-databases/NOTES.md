# Step 5 notes

**Live /mcp URL:** https://learn-mcp-step-05.anastoufiq.workers.dev/mcp

## Normalizing Stockroom's sales spreadsheet

The demo company kept its sales in one spreadsheet, loaded unchanged by migration `0001` into `staging.flat_sales`: 383 rows, one per order line, for 175 orders from 2025-12-01 to 2026-11-30. Every row repeats the customer's name, email and city and the product's name, category and price.

Migrations `0003`, `0004` and `0005` take it through the first three normal forms, one form per migration. The in-between tables stay in the `staging` schema so each step can be inspected. The finished design is in the `public` schema.

### Where we started: the anomalies

`db/demos/flat-sales-anomalies.sql` (run with `npm run db:sql -- db/demos/flat-sales-anomalies.sql`) shows each one, inside a transaction that is rolled back.

| Anomaly | What happens in the sheet |
| --- | --- |
| **Update** | A fact stored on many rows has to be changed on all of them. Updating Liberty Grocers' city on its latest order changes 4 rows and leaves 39 saying Lahore, so the sheet says it's in two cities. Gulshan Mart is already like this: 31 rows say Karachi, 18 say Hyderabad. |
| **Insert** | A fact with no order can't be stored. A new product, Green Tea 200g, fails with `23502 null value in column "order_id"`. The usual workaround, a made-up order with quantity 0, turns the totals into 176 orders and 12 customers. |
| **Delete** | Deleting one fact deletes others. Cancelling SO-10049, Quetta Fresh Supplies' only order, also erases everything known about that customer and about Saffron 1g, which was only sold on that order. |

### Before normalizing: the company in every key (`0002`)

`0001` keyed the sheet by `row_no` alone. Every company's sheet has a row 1, so once a second company's data is loaded, `row_no` no longer identifies a row. Book lesson 19.7: the company goes in every key. `0001` was already applied, and an applied migration never changes, so `0002` changes the key to `(org_id, row_no)`.

### First normal form (1NF), `0003`

**The rule.** Every cell holds one value, and there are no repeating groups.

**What breaks it.** Four rows (SO-10052, SO-10057, SO-10142, SO-10155) hold a whole order in one row, as comma-separated lists in `product_name`, `product_category`, `unit_price` and `quantity`, for example `'Chakki Atta 10kg, Salted Crisps x24'` with quantities `'8, 1'`. Because those cells hold lists, `unit_price` and `quantity` had to be text, so you can't add them up.

**The migration.** `staging.sales_1nf` holds one product per row. Each list is split and the nth product paired with the nth category, price and quantity (`unnest` over several arrays at once). The migration first checks that every row's lists have the same length and stops if not. Prices become `numeric(10,2)` and quantities `integer`.

**The result.** 390 order lines, keyed by `(org_id, order_id, product_name)`. No order lists a product twice, so that key picks out exactly one line.

### Second normal form (2NF), `0004`

**The rule.** Every non-key column depends on the whole key, not on part of it. This only matters when the key has more than one column, as `(org_id, order_id, product_name)` does.

**What breaks it.**

- `order_date`, `customer_name`, `customer_email` and `customer_city` depend on the order alone, `(org_id, order_id)`. An order with three products repeats them three times.
- `product_category` depends on the product alone, `(org_id, product_name)`.
- `unit_price` and `quantity` depend on the whole key: they are what this order paid, and how many, for this product.

**The migration.** One table for each part of the key:

| Table | Key | Rows |
| --- | --- | --- |
| `staging.orders_2nf` | `(org_id, order_id)` | 175 |
| `staging.products_2nf` | `(org_id, product_name)` | 18 |
| `staging.order_lines_2nf` | `(org_id, order_id, product_name)` | 390 |

The primary keys double as a check on the analysis. If an order had two dates or a product two categories, `SELECT DISTINCT` would produce two rows with one key and the migration would fail. It didn't. A product's list price is the latest price it sold for, because Sunflower Oil 5L sold for 2950.00 before July 2026 and 3150.00 after.

### Third normal form (3NF), `0005`

**The rule.** Every non-key column depends on the key and nothing but the key. No column may depend on another non-key column.

**What breaks it.**

- In `orders_2nf`, `customer_name` and `customer_city` depend on `customer_email`, not on the order: order → customer → city. That transitive dependency is exactly what gave Gulshan Mart two cities. Its city was stored once per order, so some orders could be updated and others not.
- In `products_2nf`, the category is a thing of its own, typed out as text on every product. Giving it a table stores each name once, means a product can only point at a category that exists (no `'Rice & Grain'` typo), and lets a category exist before any product is in it.

**The migration.** Five tables in `public`: `categories` (6 rows), `products` (18), `customers` (11), `orders` (175) and `order_items` (390). Customers, categories and products get a generated ID, because names and emails can change. Orders keep their business number (`SO-10001`). Gulshan Mart becomes one customer, with the city from its latest order, Hyderabad.

**Nothing was lost.** Total revenue is Rs 3,960,040.00 in `staging.sales_1nf` and in `order_items`, and the tests check this.

### The copy we keep on purpose: `order_items.unit_price`

`order_items.unit_price` looks like `products.list_price` stored again, which 3NF would forbid. It isn't the same fact. `list_price` is what the product costs today; `unit_price` is what this order paid, fixed at the moment of sale. Sunflower Oil 5L has a list price of 3150.00, and its order items keep both prices: 14 lines at 2950.00 and 7 at 3150.00. If order lines read the price from `products`, raising a price would silently rewrite every past invoice and every revenue report.

### The company in every key (book lesson 19.7)

Every row has an `org_id`, the company from step 4. It is the first column of every primary key, and every foreign key includes it:

- `orders (org_id, customer_id)` → `customers (org_id, customer_id)`
- `order_items (org_id, order_id)` → `orders (org_id, order_id)`
- `order_items (org_id, product_id)` → `products (org_id, product_id)`
- `products (org_id, category_id)` → `categories (org_id, category_id)`

A row in one company can't point at another company's row: the key it names, (its own company, that ID), doesn't exist. The test inserts an order for `other-company` with a demo customer's ID and gets `23503`. Step 6 adds row-level security on top, so a query can't even see another company's rows.

### Constraints

| Constraint | Where | What it stops |
| --- | --- | --- |
| `NOT NULL` | every column | half-filled rows |
| `CHECK (quantity > 0)`, `CHECK (unit_price >= 0)`, `CHECK (list_price >= 0)` | `order_items`, `products` | zero-quantity lines and negative prices, like the made-up order in the insert anomaly |
| `CHECK (email = lower(email) AND email LIKE '_%@_%._%')` | `customers` | `Orders@GulshanMart.pk` becoming a second customer |
| `CHECK (btrim(name) <> '')` and similar | names, cities, order numbers, `org_id` | blank values that are technically not null |
| `UNIQUE (org_id, email)` | `customers` | the same customer twice in one company |
| `UNIQUE (org_id, name)` | `products`, `categories` | the same product or category twice in one company |
| Foreign keys without `ON DELETE` | `orders` → `customers`, `order_items` → `products` | the delete anomaly: a customer or product that has sales can't be deleted |
| `ON DELETE CASCADE` | `order_items` → `orders` | orphaned lines: deleting an order deletes its items |

How each anomaly looks now:

- **Update:** a city is stored once, on the customer.
- **Insert:** a product can exist with no orders. The test adds Green Tea 200g.
- **Delete:** deleting Quetta Fresh Supplies while it has orders fails with `23503`.

### ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers ||--o{ orders : "places"
    orders ||--|{ order_items : "contains"
    products ||--o{ order_items : "is sold as"

    categories {
        text org_id PK "company"
        bigint category_id PK
        text name "UNIQUE per company"
    }
    products {
        text org_id PK, FK "company"
        bigint product_id PK
        bigint category_id FK
        text name "UNIQUE per company"
        numeric list_price "today's price, >= 0"
    }
    customers {
        text org_id PK "company"
        bigint customer_id PK
        text name
        text email "UNIQUE per company, lowercase"
        text city
    }
    orders {
        text org_id PK, FK "company"
        text order_id PK "e.g. SO-10001"
        bigint customer_id FK
        date order_date
    }
    order_items {
        text org_id PK, FK "company"
        text order_id PK, FK
        bigint product_id PK, FK
        integer quantity "> 0"
        numeric unit_price "price paid, kept on purpose"
    }
```

### Seeding your own company

The sample data belongs to `demo-company`. When you sign in, your account belongs to your own company, which has a different `org_id`, so you see nothing until the data is copied:

1. Sign in to this step's server once, so your company exists in its auth database.
2. Find your company's ID: `npx wrangler d1 execute learn-mcp-step-05-auth --local --command "SELECT id, name FROM organization"`. Use `--local` for `npm run dev` and `--remote` for the deployed server; they are different databases.
3. Run `npm run db:seed -- <that id>`. It copies into the branch in `MIGRATE_DATABASE_URL`: your dev branch for local runs, the step-05 branch for the deployed server.

Running the seed twice changes nothing.

## Reflection

_At the end of the step, write three lines in your own words: what you learned, what was hard and how you got past it, and what you will learn next on your own._
