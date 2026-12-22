// Stockroom's money is Pakistani rupees, shown without paisa: "Rs 12,345".
const pkr = new Intl.NumberFormat("en-PK", { style: "currency", currency: "PKR", maximumFractionDigits: 0 });

export function formatPkr(amount: number): string {
  return pkr.format(amount);
}

const count = new Intl.NumberFormat("en-PK");

export function formatCount(value: number): string {
  return count.format(value);
}

// Short figures for chart labels: "Rs 1.2M", "Rs 950K".
const pkrCompact = new Intl.NumberFormat("en-PK", {
  style: "currency",
  currency: "PKR",
  notation: "compact",
  maximumFractionDigits: 1,
});

export function formatPkrCompact(amount: number): string {
  return pkrCompact.format(amount);
}

// "2026-03" -> "Mar 2026". Read as UTC so no time zone moves the month.
const monthFormat = new Intl.DateTimeFormat("en-PK", { month: "short", year: "numeric", timeZone: "UTC" });
export function formatMonth(yyyyMm: string): string {
  const date = new Date(`${yyyyMm}-01T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? yyyyMm : monthFormat.format(date);
}
