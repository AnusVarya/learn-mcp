// One bar of a chart (charts.tsx draws them).
export type Bar = {
  label: string;
  detail: string | null;
  value: number;
  /** The exact figures, shown on hover. */
  note: string;
  /** The "other" bar: drawn in grey. */
  muted?: boolean;
};
