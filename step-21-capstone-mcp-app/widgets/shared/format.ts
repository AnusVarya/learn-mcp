// Money is in the company's own currency, which the tool's result names.

export function formatMoney(amount: number, currency: string | null): string {
  if (!currency) return formatCount(amount);
  return new Intl.NumberFormat("en", { style: "currency", currency, maximumFractionDigits: 2, minimumFractionDigits: 0 }).format(amount);
}

const count = new Intl.NumberFormat("en", { maximumFractionDigits: 2 });

export function formatCount(value: number): string {
  return count.format(value);
}

// "2026-12-28" -> "28 Dec". Read as UTC so no time zone moves the day.
const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
export function formatDay(isoDate: string): string {
  const date = new Date(`${isoDate.slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? isoDate : day.format(date);
}
