// Turns show_dashboard's period into dates, on the server, so the model never
// does date arithmetic. Quarters and years are the company's fiscal ones.
// Days are UTC, like the dates the other sales tools default to.

export const PERIODS = ["this_month", "last_month", "this_quarter", "last_quarter", "this_year", "last_12_months"] as const;
export type Period = (typeof PERIODS)[number];

/** Dates are YYYY-MM-DD and both ends are included. */
export type Range = { from: string; to: string };

const iso = (date: Date) => date.toISOString().slice(0, 10);
/** The first day of a month; months outside 0 to 11 roll into other years. */
const monthStart = (year: number, month: number) => new Date(Date.UTC(year, month, 1));
const parse = (day: string) => new Date(`${day}T00:00:00Z`);
const addDays = (date: Date, days: number) => new Date(date.getTime() + days * 86_400_000);

export function resolvePeriod(period: Period, today: Date, fiscalStartMonth: number): Range {
  const year = today.getUTCFullYear();
  const month = today.getUTCMonth();
  // Months since the current fiscal year began, 0 to 11.
  const intoYear = (month - (fiscalStartMonth - 1) + 12) % 12;
  const quarterStart = month - (intoYear % 3);
  const soFar = (start: Date): Range => ({ from: iso(start), to: iso(today) });
  const whole = (start: number, months: number): Range => ({
    from: iso(monthStart(year, start)),
    to: iso(addDays(monthStart(year, start + months), -1)),
  });
  switch (period) {
    case "this_month":
      return soFar(monthStart(year, month));
    case "last_month":
      return whole(month - 1, 1);
    case "this_quarter":
      return soFar(monthStart(year, quarterStart));
    case "last_quarter":
      return whole(quarterStart - 3, 3);
    case "this_year":
      return soFar(monthStart(year, month - intoYear));
    case "last_12_months":
      return soFar(monthStart(year, month - 11));
  }
}

/**
 * The same length of time just before: whole calendar months compare with
 * that many whole months, anything else with the same number of days.
 */
export function previousRange({ from, to }: Range): Range {
  const start = parse(from);
  const end = parse(to);
  const next = addDays(end, 1);
  const before = addDays(start, -1);
  if (start.getUTCDate() === 1 && next.getUTCDate() === 1) {
    const months = (next.getUTCFullYear() - start.getUTCFullYear()) * 12 + next.getUTCMonth() - start.getUTCMonth();
    return { from: iso(monthStart(start.getUTCFullYear(), start.getUTCMonth() - months)), to: iso(before) };
  }
  const days = Math.round((end.getTime() - start.getTime()) / 86_400_000);
  return { from: iso(addDays(before, -days)), to: iso(before) };
}
