// Which months a report covers: a year, or up to three (step 14). Worked out
// once, when the report is started, and kept on its row. A Workflow step must
// never work it out from the clock: a run that started on 30 November and was
// retried on 1 December would otherwise read one year and label it as another.

/** Both days are included (YYYY-MM-DD). */
export type ReportPeriod = { from: string; to: string };

const YEAR = 12;
/** The longest report (migration 0016 allows no more). */
export const MAX_MONTHS = 36;

const isoDay = (year: number, month: number, day: number) => new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10);

/** The last `months` complete months before `now` (UTC), or `months` months from January of `year`. */
export function reportPeriod(now: Date, year?: number, months = YEAR): ReportPeriod {
  // Day 0 of a month is the last day of the month before.
  if (year !== undefined) return { from: isoDay(year, 0, 1), to: isoDay(year, months, 0) };
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  return { from: isoDay(y, m - months, 1), to: isoDay(y, m, 0) };
}

const monthNumber = (day: string) => Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7));

/** How many months the period covers. */
export const monthCount = ({ from, to }: ReportPeriod) => monthNumber(to) - monthNumber(from) + 1;

/** Whether the person has to confirm the report's size before it runs: anything over a year. */
export const needsConfirmation = (period: ReportPeriod) => monthCount(period) > YEAR;

/** The period's months, as YYYY-MM, oldest first. */
export function monthsOf(period: ReportPeriod): string[] {
  const [year, month] = period.from.split("-").map(Number) as [number, number];
  return Array.from({ length: monthCount(period) }, (_, i) => isoDay(year, month - 1 + i, 1).slice(0, 7));
}
