// Two small SVG charts, drawn by hand instead of with a chart library, which
// would add a few hundred KB to the widget. Colours come from CSS (fill:
// var(...)) so the bars follow the host's theme. Each bar has a <title>, so
// hovering it, or a screen reader, gives the exact figures.

import "./charts.css";

export type Bar = {
  label: string;
  detail: string | null;
  value: number;
  /** The exact figures, shown on hover. */
  note: string;
  /** The "other" bar: drawn in grey. */
  muted?: boolean;
};

type ChartProps = { title: string; bars: Bar[]; format: (value: number) => string };

const shorten = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Horizontal bars, one row each: for products and customers, whose names are long. */
export function BarChart({ title, bars, format }: ChartProps) {
  const width = 600;
  const labelWidth = 190;
  const valueWidth = 80;
  const row = 28;
  const height = bars.length * row;
  const max = Math.max(...bars.map((b) => b.value), 1);
  const scale = (width - labelWidth - valueWidth) / max;

  return (
    <svg className="chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={title}>
      {bars.map((bar, i) => {
        const y = i * row;
        const barWidth = Math.max(bar.value * scale, 1);
        return (
          <g key={`${bar.label}-${i}`} className={bar.muted ? "bar muted-bar" : "bar"}>
            <title>{`${bar.label}${bar.detail ? ` (${bar.detail})` : ""}: ${bar.note}`}</title>
            <text className="label" x={labelWidth - 8} y={y + row / 2} textAnchor="end" dominantBaseline="middle">
              {shorten(bar.label, 26)}
            </text>
            <rect x={labelWidth} y={y + 5} width={barWidth} height={row - 10} rx={3} />
            <text className="value" x={labelWidth + barWidth + 6} y={y + row / 2} dominantBaseline="middle">
              {format(bar.value)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

/** Vertical columns, left to right: for months, so time reads as it does on a calendar. */
export function ColumnChart({ title, bars, format }: ChartProps) {
  const width = 600;
  const height = 240;
  const top = 22; // room for the value above the tallest column
  const bottom = 26; // room for the month under each column
  const plot = height - top - bottom;
  const slot = width / Math.max(bars.length, 1);
  const columnWidth = Math.min(slot * 0.7, 48);
  const max = Math.max(...bars.map((b) => b.value), 1);
  // About 12 labels fit side by side: with 24 months label every other one,
  // with 36 every third. Hovering a column still gives its exact figures.
  const every = Math.max(Math.ceil(bars.length / 12), 1);

  return (
    <svg className="chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={title}>
      <line className="axis" x1={0} x2={width} y1={top + plot} y2={top + plot} />
      {bars.map((bar, i) => {
        const columnHeight = Math.max((bar.value / max) * plot, 1);
        const x = i * slot + (slot - columnWidth) / 2;
        const y = top + plot - columnHeight;
        const labelled = i % every === 0;
        return (
          <g key={`${bar.label}-${i}`} className="bar">
            <title>{`${bar.label}: ${bar.note}`}</title>
            <rect x={x} y={y} width={columnWidth} height={columnHeight} rx={3} />
            {labelled && (
              <text className="value" x={x + columnWidth / 2} y={y - 5} textAnchor="middle">
                {format(bar.value)}
              </text>
            )}
            {labelled && (
              <text className="label" x={x + columnWidth / 2} y={height - 8} textAnchor="middle">
                {bar.label}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}
