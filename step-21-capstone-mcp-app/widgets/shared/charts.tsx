// The library's Chart, as two small SVG drawings, drawn by hand instead of with a chart library, which
// would add a few hundred KB to the widget. Colours come from CSS (fill:
// var(...)) so the bars follow the host's theme. Each bar has a <title>, so
// hovering it, or a screen reader, gives the exact figures.

import "./charts.css";
import { Panel, type PanelProps } from "./panel";

// The Bar type lives in bar.ts, so code that only builds bars (and its tests)
// doesn't pull in this file and its CSS.
import type { Bar } from "./bar";
export type { Bar };

type ChartProps = { title: string; bars: Bar[]; format: (value: number) => string };

const shorten = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export type ChartKind = "columns" | "bars";

/** The library's chart: columns for a run over time, bars for a ranking. */
export function Chart({ data, kind, format, ...panel }: PanelProps & { data: Bar[]; kind: ChartKind; format: (value: number) => string }) {
  const Drawing = kind === "columns" ? ColumnChart : BarChart;
  return (
    <Panel {...panel}>
      <Drawing title={panel.title} bars={data} format={format} />
    </Panel>
  );
}

/** Horizontal bars, one row each: for products and customers, whose names are long. */
function BarChart({ title, bars, format }: ChartProps) {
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
function ColumnChart({ title, bars, format }: ChartProps) {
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
          <g key={`${bar.label}-${i}`} className={bar.estimate ? "bar estimate-bar" : "bar"}>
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
