// Which year a report covers. Worked out once, when the report is started, and
// kept on its row. A Workflow step must never work it out from the clock: a
// run that started on 30 November and was retried on 1 December would
// otherwise read one year and label it as another.

/** Both days are included (YYYY-MM-DD). */
export type ReportPeriod = { from: string; to: string };

const isoDay = (year: number, month: number, day: number) => new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10);

/** The last 12 complete months before `now` (UTC), or the calendar year `year`. */
export function reportPeriod(now: Date, year?: number): ReportPeriod {
  if (year !== undefined) return { from: `${year}-01-01`, to: `${year}-12-31` };
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  // Day 0 of this month is the last day of the month before.
  return { from: isoDay(y - 1, m, 1), to: isoDay(y, m, 0) };
}

/** The period's 12 months, as YYYY-MM, oldest first. */
export function monthsOf(period: ReportPeriod): string[] {
  const [year, month] = period.from.split("-").map(Number) as [number, number];
  return Array.from({ length: 12 }, (_, i) => isoDay(year, month - 1 + i, 1).slice(0, 7));
}
