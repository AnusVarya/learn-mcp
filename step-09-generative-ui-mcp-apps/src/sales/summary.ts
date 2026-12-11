import type { Db } from "../db/client";
import { LINES } from "./questions";

// The queries behind get_sales_summary: sales totals by month, product or
// customer. They build on LINES, the same base as answer_business_question
// (src/sales/questions.ts), so a summary and a question about the same dates
// always agree. Parameters, as there:
//   $1 the company, from the verified token   $2, $3 the date range
//   $4 how many groups to show

export const GROUP_BYS = ["month", "product", "customer"] as const;
export type GroupBy = (typeof GROUP_BYS)[number];

type Grouping = {
  /** One row per group: its name (label), a detail, and its orders, units and revenue. */
  groups: string;
  /** Which groups to show when there are too many: the most recent months, the biggest sellers. */
  rank: string;
  /** The order to show them in. */
  show: string;
};

// Fixed SQL for each grouping. Only these three strings are ever used; the
// model picks one by name and never sends SQL.
const GROUPINGS: Record<GroupBy, Grouping> = {
  month: {
    groups: `
      SELECT to_char(date_trunc('month', l.order_date), 'YYYY-MM') AS label, NULL::text AS detail,
             count(DISTINCT l.order_id)::int AS orders, sum(l.quantity)::int AS units, sum(l.line_total) AS revenue
      FROM lines AS l GROUP BY 1`,
    rank: "label DESC",
    show: "label", // the most recent months, oldest first, like a chart
  },
  product: {
    groups: `
      SELECT p.name AS label, c.name AS detail,
             count(DISTINCT l.order_id)::int AS orders, sum(l.quantity)::int AS units, sum(l.line_total) AS revenue
      FROM lines AS l
      JOIN products AS p ON p.org_id = $1 AND p.product_id = l.product_id
      JOIN categories AS c ON c.org_id = $1 AND c.category_id = p.category_id
      GROUP BY p.product_id, p.name, c.name`,
    rank: "revenue DESC, label",
    show: "rn",
  },
  customer: {
    groups: `
      SELECT cu.name AS label, cu.city AS detail,
             count(DISTINCT l.order_id)::int AS orders, sum(l.quantity)::int AS units, sum(l.line_total) AS revenue
      FROM lines AS l
      JOIN customers AS cu ON cu.org_id = $1 AND cu.customer_id = l.customer_id
      GROUP BY cu.customer_id, cu.name, cu.city`,
    rank: "revenue DESC, label",
    show: "rn",
  },
};

const ranked = (g: Grouping) => `
  WITH ${LINES},
  groups AS (${g.groups}),
  ranked AS (
    SELECT *, row_number() OVER (ORDER BY ${g.rank}) AS rn, sum(revenue) OVER () AS all_revenue
    FROM groups
  )`;

export type SummaryGroup = {
  group: string;
  detail: string | null;
  orders: number;
  units: number;
  revenue: number;
  share_percent: number;
};

export type SummaryTotals = {
  /** The groups not shown, added up, or null when every group is shown. */
  rest: { groups: number; units: number; revenue: number; share_percent: number } | null;
  /** Every group in the date range. */
  total: { groups: number; orders: number; units: number; revenue: number };
};

export async function salesSummary(
  db: Db,
  orgId: string,
  groupBy: GroupBy,
  from: string | null,
  to: string | null,
  limit: number,
): Promise<{ groups: SummaryGroup[] } & SummaryTotals> {
  const g = GROUPINGS[groupBy];
  const params = [orgId, from, to, limit];

  const { rows: groups } = await db.query<SummaryGroup>(
    `${ranked(g)}
     SELECT label AS "group", detail, orders, units, round(revenue, 2)::float8 AS revenue,
            round(100 * revenue / nullif(all_revenue, 0), 1)::float8 AS share_percent
     FROM ranked WHERE rn <= $4 ORDER BY ${g.show}`,
    params,
  );

  // The rest and the total come from the same rows, so shown + rest = total
  // exactly. The rest has no order count: one order can buy several products,
  // so adding the groups' order counts would count it more than once.
  const { rows } = await db.query<{
    rest_groups: number;
    rest_units: number;
    rest_revenue: number;
    rest_share: number | null;
    groups: number;
    orders: number;
    units: number;
    revenue: number;
  }>(
    `${ranked(g)}
     SELECT
       (SELECT count(*)::int FROM ranked WHERE rn > $4) AS rest_groups,
       (SELECT coalesce(sum(units), 0)::int FROM ranked WHERE rn > $4) AS rest_units,
       (SELECT round(coalesce(sum(revenue), 0), 2)::float8 FROM ranked WHERE rn > $4) AS rest_revenue,
       (SELECT round(100 * sum(revenue) / nullif(max(all_revenue), 0), 1)::float8 FROM ranked WHERE rn > $4) AS rest_share,
       (SELECT count(*)::int FROM ranked) AS groups,
       (SELECT count(DISTINCT order_id)::int FROM lines) AS orders,
       (SELECT coalesce(sum(quantity), 0)::int FROM lines) AS units,
       (SELECT round(coalesce(sum(line_total), 0), 2)::float8 FROM lines) AS revenue`,
    params,
  );
  const t = rows[0];
  if (!t) throw new Error("The summary totals query returned no row.");
  return {
    groups,
    rest:
      t.rest_groups > 0
        ? { groups: t.rest_groups, units: t.rest_units, revenue: t.rest_revenue, share_percent: t.rest_share ?? 0 }
        : null,
    total: { groups: t.groups, orders: t.orders, units: t.units, revenue: t.revenue },
  };
}
