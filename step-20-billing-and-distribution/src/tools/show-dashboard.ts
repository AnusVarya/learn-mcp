import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { getCompanySettings } from "../company/settings";
import { forTenant } from "../db/client";
import { logSafely } from "../db/safe-error";
import { findOwnImports } from "../imports/status";
import * as queries from "../sales/dashboard";
import { addMonths, forecast, HISTORY_MONTHS } from "../sales/forecast";
import { PERIODS, previousRange, type Range, resolvePeriod } from "../sales/periods";
import { salesSummary } from "../sales/summary";
import { untrusted } from "../shared/untrusted";
import { userState } from "../state/user-state-stub";
import type { TenantContext } from "../tenant/context";
import { tenantEnvelope } from "../tenant/keys";
import { widgetUri } from "../widgets/resources";
import { toolError } from "./errors";

// Step 19: the intent-driven dashboard (DASHBOARD.md). The model picks up to
// six panels from a fixed list and the server fills each one for the caller's
// company. The model never sends HTML, SQL, figures or a company ID; it only
// chooses. Each panel is read on its own, so one that fails says so and the
// others still show.

const MAX_PANELS = 6;
const MAX_GROUPS = 24;
const MAX_ROWS = 20;
const METRICS = ["revenue", "orders", "units", "average_order_value"] as const;
const CHARTS = ["month", "product", "customer", "category", "city"] as const;
const TABLES = ["large_orders", "slow_products", "repeat_customers"] as const;
const TYPES = "kpi, chart, table, forecast, draft, imports";

const PanelInput = z.discriminatedUnion(
  "type",
  [
    z.strictObject({ type: z.literal("kpi"), metric: z.enum(METRICS).describe("The headline number.") }),
    z.strictObject({
      type: z.literal("chart"),
      group_by: z.enum(CHARTS).describe("Revenue by month over time, or ranked by product, customer, category or city."),
      limit: z.number().int().min(1).max(MAX_GROUPS).default(12).describe("How many groups to show."),
    }),
    z.strictObject({
      type: z.literal("table"),
      rows: z
        .enum(TABLES)
        .describe("large_orders (at or above the company's threshold), slow_products (fewest units) or repeat_customers (two or more orders)."),
      limit: z.number().int().min(1).max(MAX_ROWS).default(10).describe("How many rows to show."),
    }),
    z.strictObject({
      type: z.literal("forecast"),
      months: z
        .number()
        .int()
        .min(1)
        .max(6)
        .default(4)
        .describe("How many months to estimate, starting with the current one. 4 covers next quarter. The period doesn't apply."),
    }),
    z.strictObject({ type: z.literal("draft") }),
    z.strictObject({ type: z.literal("imports") }),
  ],
  { error: (issue) => (issue.code === "invalid_union" ? `Unknown panel type. Use one of: ${TYPES}.` : undefined) },
);
type PanelInput = z.infer<typeof PanelInput>;

const DashboardInput = z.strictObject({
  period: z
    .enum(PERIODS)
    .optional()
    .describe("The dates to cover (default last_12_months). Quarters and years follow the company's fiscal year. Or give from and to instead."),
  from: z.iso.date().max(10).optional().describe("Start date (YYYY-MM-DD), for a period not in the list, such as one named month. Give with 'to'."),
  to: z.iso.date().max(10).optional().describe("End date (YYYY-MM-DD). Give with 'from'."),
  panels: z.array(PanelInput).min(1).max(MAX_PANELS).describe(`What to show, in order: 1 to ${MAX_PANELS} panels. Pick only what answers the question.`),
});

const Panel = z.object({
  type: z.enum(["kpi", "chart", "table", "forecast", "draft", "imports"]),
  title: z.string(),
  state: z.enum(["ready", "empty", "error"]),
  message: z.string().optional().describe("Why there's nothing to show."),
  note: z.string().optional().describe("How to read the figures."),
  kpi: z
    .object({ value: z.number(), money: z.boolean(), previous: z.number(), change_percent: z.number().nullable() })
    .optional(),
  chart: z
    .object({
      style: z.enum(["columns", "bars"]),
      points: z.array(z.object({ label: z.string(), value: z.number(), estimate: z.boolean().optional() })),
    })
    .optional(),
  table: z
    .object({
      columns: z.array(z.object({ label: z.string(), format: z.enum(["text", "money", "count"]) })),
      rows: z.array(z.array(z.union([z.string(), z.number()]))),
    })
    .optional(),
});
type Panel = z.infer<typeof Panel>;

const DashboardOutput = z.object({
  period: z.object({ name: z.enum(PERIODS).nullable(), from: z.string(), to: z.string() }),
  previous: z.object({ from: z.string(), to: z.string() }).describe("What the KPI changes are compared with."),
  panels: z.array(Panel),
});
type Dashboard = z.infer<typeof DashboardOutput>;

type Context = { tenant: TenantContext; range: Range; previous: Range; today: Date; threshold: number | null };

const KPI_TITLES = { revenue: "Revenue", orders: "Orders", units: "Units sold", average_order_value: "Average order value" } as const;
const TABLE_TITLES = { large_orders: "Large orders", slow_products: "Slowest-selling products", repeat_customers: "Repeat customers" } as const;

function titleOf(panel: PanelInput): string {
  switch (panel.type) {
    case "kpi":
      return KPI_TITLES[panel.metric];
    case "chart":
      return `Revenue by ${panel.group_by}`;
    case "table":
      return TABLE_TITLES[panel.rows];
    case "forecast":
      return "Sales forecast (estimate)";
    case "draft":
      return "Your draft order";
    case "imports":
      return "Your recent imports";
  }
}

const metricOf = (t: queries.Totals, metric: (typeof METRICS)[number]) =>
  metric === "average_order_value" ? (t.orders === 0 ? 0 : Math.round((t.revenue / t.orders) * 100) / 100) : t[metric];

type Filled = Omit<Panel, "type" | "title">;
const empty = (message: string): Filled => ({ state: "empty", message });

function chart(style: "columns" | "bars", points: NonNullable<Panel["chart"]>["points"], none: string): Filled {
  return points.length === 0 ? empty(none) : { state: "ready", chart: { style, points } };
}

function table(columns: NonNullable<Panel["table"]>["columns"], rows: Array<Array<string | number>>, none: string): Filled {
  return rows.length === 0 ? empty(none) : { state: "ready", table: { columns, rows } };
}

const NO_ORDERS = "No orders in this period.";

async function fill(panel: PanelInput, { tenant, range, previous, today, threshold }: Context): Promise<Filled> {
  const { orgId } = tenant;
  const read = <T>(query: Parameters<typeof forTenant<T>>[1]) => forTenant(tenant, query);

  switch (panel.type) {
    case "kpi": {
      const [now, before] = await read(async (db) => [await queries.totals(db, orgId, range), await queries.totals(db, orgId, previous)] as const);
      if (now.orders === 0) return empty(NO_ORDERS);
      const value = metricOf(now, panel.metric);
      const was = metricOf(before, panel.metric);
      return {
        state: "ready",
        kpi: {
          value,
          money: panel.metric === "revenue" || panel.metric === "average_order_value",
          previous: was,
          change_percent: was === 0 ? null : Math.round(((value - was) / was) * 100),
        },
      };
    }
    case "chart": {
      const by = panel.group_by;
      if (by === "category" || by === "city") {
        const groups = await read((db) => queries.revenueBy(db, orgId, range, by, panel.limit));
        return chart("bars", groups.map((g) => ({ label: g.label, value: g.revenue })), NO_ORDERS);
      }
      const summary = await read((db) => salesSummary(db, orgId, by, range.from, range.to, panel.limit));
      return chart(by === "month" ? "columns" : "bars", summary.groups.map((g) => ({ label: g.group, value: g.revenue })), NO_ORDERS);
    }
    case "table": {
      if (panel.rows === "large_orders") {
        if (threshold === null) {
          return empty("No large-order threshold is set. An admin can set sales_threshold with update_company_settings.");
        }
        const rows = await read((db) => queries.largeOrders(db, orgId, range, threshold, panel.limit));
        return table(
          [
            { label: "Order", format: "text" },
            { label: "Date", format: "text" },
            { label: "Customer", format: "text" },
            { label: "Total", format: "money" },
          ],
          rows.map((r) => [r.order, r.date, r.customer, r.total]),
          "No large orders in this period.",
        );
      }
      if (panel.rows === "slow_products") {
        const rows = await read((db) => queries.slowProducts(db, orgId, range, panel.limit));
        return table(
          [
            { label: "Product", format: "text" },
            { label: "Category", format: "text" },
            { label: "Units", format: "count" },
            { label: "Revenue", format: "money" },
          ],
          rows.map((r) => [r.product, r.category, r.units, r.revenue]),
          "This company has no products yet.",
        );
      }
      const rows = await read((db) => queries.repeatCustomers(db, orgId, range, panel.limit));
      return table(
        [
          { label: "Customer", format: "text" },
          { label: "City", format: "text" },
          { label: "Orders", format: "count" },
          { label: "Revenue", format: "money" },
        ],
        rows.map((r) => [r.customer, r.city, r.orders, r.revenue]),
        "No customer ordered more than once in this period.",
      );
    }
    case "forecast": {
      // Only complete months: the current one is still filling up.
      const current = today.toISOString().slice(0, 7);
      const months = Array.from({ length: HISTORY_MONTHS }, (_, i) => addMonths(current, i - HISTORY_MONTHS));
      const lastDay = new Date(Date.parse(`${current}-01T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
      const found = await read((db) => queries.monthlyRevenue(db, orgId, { from: `${months[0]}-01`, to: lastDay }));
      if (found.firstMonth === null || found.firstMonth > months[0]! || found.months.length === 0) {
        return empty(`A forecast needs ${HISTORY_MONTHS} complete months of orders, and this company doesn't have them yet.`);
      }
      const history = months.map((month) => ({ month, revenue: found.months.find((m) => m.month === month)?.revenue ?? 0 }));
      return {
        state: "ready",
        note: `Estimate: a straight line through ${months[0]} to ${months.at(-1)}. It ignores seasons, prices and stock.`,
        chart: {
          style: "columns",
          points: [
            ...history.map((h) => ({ label: h.month, value: h.revenue })),
            ...forecast(history, panel.months).map((f) => ({ label: f.month, value: f.revenue, estimate: true })),
          ],
        },
      };
    }
    case "draft": {
      const result = await userState(tenant).viewDraft(tenantEnvelope(tenant));
      if (!result.ok) return { state: "error", message: result.reason };
      const draft = result.draft;
      if (!draft || (draft.lines.length === 0 && !draft.customer)) return empty("You have no draft order.");
      const note = draft.customer ? `For ${draft.customer}. Not ordered yet.` : "No customer chosen. Not ordered yet.";
      return {
        ...table(
          [
            { label: "Product", format: "text" },
            { label: "Quantity", format: "count" },
          ],
          draft.lines.map((l) => [l.product, l.quantity]),
          "The draft has no products yet.",
        ),
        note,
      };
    }
    case "imports": {
      // Only the caller's own imports, as in get_import_status.
      const found = await read((db) => findOwnImports(db, orgId, tenant.userId, null, 5));
      return table(
        [
          { label: "Started", format: "text" },
          { label: "Status", format: "text" },
          { label: "Rows created", format: "count" },
          { label: "Rows failed", format: "count" },
          { label: "Rows in all", format: "count" },
        ],
        found.map((i) => [i.created_at.toISOString().slice(0, 16).replace("T", " "), i.status, i.rows_created, i.rows_failed, i.total_rows]),
        "You haven't started any imports.",
      );
    }
  }
}

/** Every figure as text, for the model and for clients without widgets. */
function asText({ period, previous, panels }: Dashboard): string {
  const oneLine = (value: string | number) => String(value).replace(/\s*[\r\n]+\s*/g, " ").replaceAll("|", "\\|");
  const lines = panels.flatMap((panel) => {
    const head = [`## ${panel.title}`];
    if (panel.message) head.push(panel.message);
    if (panel.note) head.push(panel.note);
    if (panel.kpi) {
      const unit = panel.kpi.money ? " PKR" : "";
      const change = panel.kpi.change_percent === null ? "nothing to compare with" : `${panel.kpi.change_percent}%`;
      head.push(`${panel.kpi.value}${unit} (previous: ${panel.kpi.previous}${unit}, change: ${change})`);
    }
    for (const point of panel.chart?.points ?? []) head.push(`- ${oneLine(point.label)}: ${point.value} PKR${point.estimate ? " (estimate)" : ""}`);
    if (panel.table) {
      head.push(panel.table.columns.map((c) => c.label).join(" | "), ...panel.table.rows.map((row) => row.map(oneLine).join(" | ")));
    }
    return head;
  });
  // Names in the panels were typed by people, so the whole body is marked as data.
  return `Dashboard for ${period.from} to ${period.to}, compared with ${previous.from} to ${previous.to}.\n${untrusted("dashboard panels", lines.join("\n"))}`;
}

export function registerShowDashboard(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "show_dashboard",
    {
      title: "Sales dashboard",
      description:
        "Shows one screen built for the question, from up to six panels you choose: kpi (a headline number and its " +
        "change), chart (revenue by month, product, customer, category or city), table (large orders, " +
        "slow-selling products, repeat customers), forecast (estimated sales for coming months), draft (the " +
        "user's draft order) and imports (their bulk imports). Use it when the answer needs more than one " +
        "figure or view, for example 'how did we do last quarter?' (kpi revenue, orders and " +
        "average_order_value; chart month and product), 'what sales should we expect next quarter?' (forecast; " +
        "chart month), 'what is selling and what isn't?' (chart product; table slow_products), 'who are our best " +
        "customers and where are they?' (chart customer and city; table repeat_customers), 'where is my import " +
        "and what is in my draft?' (imports; draft) or a monthly review. For a single chart use " +
        "get_sales_summary, for a list of orders list_orders, to place an order open_order_form, and for the " +
        "yearly report generate_sales_report. In apps without widgets the figures come back as text. Money is in " +
        "Pakistani rupees (PKR).",
      inputSchema: DashboardInput,
      outputSchema: DashboardOutput,
      annotations: {
        title: "Sales dashboard",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: widgetUri("dashboard") } },
    },
    async ({ period, from, to, panels }) => {
      if ((from === undefined) !== (to === undefined)) return toolError("Give both 'from' and 'to', or neither.");
      if (from && period) return toolError("Give either 'period' or 'from' and 'to', not both.");
      if (from && to && from > to) return toolError(`'from' (${from}) is after 'to' (${to}). Swap them.`);

      // Settings give the fiscal year and the large-order threshold. Without
      // them the year starts in January and large_orders says why it's empty.
      let settings: Awaited<ReturnType<typeof getCompanySettings>> = null;
      try {
        settings = await getCompanySettings(tenant);
      } catch (error) {
        logSafely("show_dashboard couldn't read the settings", error);
      }
      const today = new Date();
      const name = from ? null : (period ?? "last_12_months");
      const range = from && to ? { from, to } : resolvePeriod(name!, today, settings?.fiscal_year_start_month ?? 1);
      const context: Context = { tenant, range, previous: previousRange(range), today, threshold: settings?.sales_threshold ?? null };

      // One panel at a time, so a dashboard never holds six connections at once.
      const filled: Panel[] = [];
      for (const panel of panels) {
        const head = { type: panel.type, title: titleOf(panel) };
        try {
          filled.push({ ...head, ...(await fill(panel, context)) });
        } catch (error) {
          logSafely(`show_dashboard failed on the ${panel.type} panel`, error);
          filled.push({ ...head, state: "error", message: "This panel couldn't be loaded. Try again in a moment." });
        }
      }

      const dashboard: Dashboard = { period: { name, ...range }, previous: context.previous, panels: filled };
      return { content: [{ type: "text", text: asText(dashboard) }], structuredContent: dashboard };
    },
  );
}
