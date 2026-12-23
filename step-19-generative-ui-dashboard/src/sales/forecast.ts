// A deliberately simple forecast: a straight line fitted (least squares) to
// the last complete months. Easy to explain to a manager, and always shown as
// an estimate with its method.

export const HISTORY_MONTHS = 6;

export type MonthRevenue = { month: string; revenue: number };

/** "2026-12" plus `n` months. */
export function addMonths(month: string, n: number): string {
  const [year, m] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(year, m - 1 + n, 1)).toISOString().slice(0, 7);
}

/**
 * The next `ahead` months after `history`, which must be consecutive months,
 * oldest first, with a zero for a month without orders.
 */
export function forecast(history: MonthRevenue[], ahead: number): MonthRevenue[] {
  const n = history.length;
  const last = history.at(-1);
  if (!last || n < 2) return [];
  const meanX = (n - 1) / 2;
  const meanY = history.reduce((sum, h) => sum + h.revenue, 0) / n;
  const spread = history.reduce((sum, _, x) => sum + (x - meanX) ** 2, 0);
  const slope = history.reduce((sum, h, x) => sum + (x - meanX) * (h.revenue - meanY), 0) / spread;
  return Array.from({ length: ahead }, (_, i) => ({
    month: addMonths(last.month, i + 1),
    revenue: Math.max(0, Math.round(meanY + slope * (n + i - meanX))),
  }));
}
