// What the dashboard widget does with its tool's result, in plain functions with
// no React and no DOM, so test/widget-data.test.ts can import them.
import type { Bar } from "../shared/bar";
import { formatCount, formatMonth, formatPkr } from "../shared/format";

export const PERIOD_LABELS = {
  this_month: "This month",
  last_month: "Last month",
  this_quarter: "This quarter",
  last_quarter: "Last quarter",
  this_year: "This year",
  last_12_months: "12 months",
} as const;
export type Period = keyof typeof PERIOD_LABELS;

export type Panel = {
  type: string;
  title: string;
  state: "ready" | "empty" | "error";
  message?: string;
  note?: string;
  kpi?: { value: number; money: boolean; previous: number; change_percent: number | null };
  chart?: { style: "columns" | "bars"; points: Array<{ label: string; value: number; estimate?: boolean }> };
  table?: { columns: Array<{ label: string; format: "text" | "money" | "count" }>; rows: Array<Array<string | number>> };
};
export type Dashboard = { period: { name: Period | null; from: string; to: string }; panels: Panel[] };

// The widget bundles no zod, to stay small, so it checks the shape by hand.
export function asDashboard(value: unknown): Dashboard | null {
  if (typeof value !== "object" || value === null) return null;
  const d = value as Partial<Dashboard>;
  if (typeof d.period?.from !== "string" || typeof d.period.to !== "string" || !Array.isArray(d.panels)) return null;
  return d as Dashboard;
}

export const formatCell = (value: string | number, format: "text" | "money" | "count") =>
  typeof value !== "number" ? value : format === "money" ? formatPkr(value) : formatCount(value);

export function kpiOf(kpi: NonNullable<Panel["kpi"]>): { value: string; detail: string } {
  const show = (n: number) => (kpi.money ? formatPkr(n) : formatCount(n));
  const change = kpi.change_percent;
  return {
    value: show(kpi.value),
    detail:
      change === null
        ? "Nothing earlier to compare with"
        : `${change > 0 ? "▲" : change < 0 ? "▼" : "="} ${Math.abs(change)}% on ${show(kpi.previous)} before`,
  };
}

export function barsOf(chart: NonNullable<Panel["chart"]>): Bar[] {
  return chart.points.map((p) => {
    const label = chart.style === "columns" ? formatMonth(p.label) : p.label;
    return {
      label,
      detail: null,
      value: p.value,
      note: `${formatPkr(p.value)}${p.estimate ? " (estimate)" : ""}`,
      estimate: p.estimate,
    };
  });
}
