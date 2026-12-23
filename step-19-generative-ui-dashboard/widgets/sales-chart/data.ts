// What the sales chart widget does with its tool's result, in plain functions with
// no React and no DOM. They live here rather than in main.tsx, which mounts
// the widget as soon as it loads, so test/widget-data.test.ts can import them.
import type { Bar } from "../shared/bar";
import { formatCount, formatMonth, formatPkr } from "../shared/format";

export const GROUP_BYS = ["month", "product", "customer"] as const;
export type GroupBy = (typeof GROUP_BYS)[number];

export type Group = { group: string; detail: string | null; orders: number; units: number; revenue: number; share_percent: number };
export type Summary = {
  group_by: GroupBy;
  from: string | null;
  to: string | null;
  groups: Group[];
  rest: { groups: number; units: number; revenue: number; share_percent: number } | null;
  total: { groups: number; orders: number; units: number; revenue: number };
};

// No zod in the widget (it would double its size), so check the shape by hand.
export function asSummary(value: unknown): Summary | null {
  if (typeof value !== "object" || value === null) return null;
  const s = value as Partial<Summary>;
  if (!GROUP_BYS.includes(s.group_by as GroupBy) || !Array.isArray(s.groups) || typeof s.total !== "object" || !s.total) {
    return null;
  }
  return s as Summary;
}

export const LABELS: Record<GroupBy, string> = { month: "Month", product: "Product", customer: "Customer" };

export function bars(summary: Summary): Bar[] {
  const groups =
    summary.group_by === "month"
      ? [...summary.groups].sort((a, b) => a.group.localeCompare(b.group)) // oldest first, left to right
      : summary.groups; // already biggest first
  const shown: Bar[] = groups.map((g) => ({
    label: summary.group_by === "month" ? formatMonth(g.group) : g.group,
    detail: g.detail,
    value: g.revenue,
    note: `${formatPkr(g.revenue)} · ${g.share_percent}% · ${formatCount(g.orders)} orders · ${formatCount(g.units)} units`,
  }));
  if (summary.rest && summary.group_by !== "month") {
    shown.push({
      label: `${formatCount(summary.rest.groups)} other ${summary.group_by}s`,
      detail: null,
      value: summary.rest.revenue,
      note: `${formatPkr(summary.rest.revenue)} · ${summary.rest.share_percent}% · ${formatCount(summary.rest.units)} units`,
      muted: true,
    });
  }
  return shown;
}

export function describeRange(summary: Summary): string {
  if (summary.from && summary.to) return `${summary.from} to ${summary.to}`;
  if (summary.from) return `from ${summary.from}`;
  if (summary.to) return `up to ${summary.to}`;
  return "all dates";
}
