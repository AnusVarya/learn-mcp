// The component library (widgets/shared/), in words: what each component shows
// and when to pick it over the others. The widget descriptions in resources.ts
// are built from these, and a tool that lets the model choose components can
// be described from the same lines.

export const COMPONENTS = {
  kpi: "KPI card: one headline number with what it covers. Pick it to answer 'how much' or 'how many'.",
  table: "Table: individual records in rows. Pick it to find, check or read particular records, not to compare totals.",
  chart: "Chart: totals compared by eye, as columns over months or bars ranking products or suppliers. Pick it for trends, rankings and comparisons.",
  form: "Form: input the user checks and sends. Pick it when something is to be created, not looked up.",
  report: "Report: a whole period in one card, with its total and several charts. Pick it for a yearly review, not for a single question.",
} as const;

export type ComponentName = keyof typeof COMPONENTS;

/** The lines for the components a widget is made of. */
export function describeComponents(...names: ComponentName[]): string {
  return names.map((name) => COMPONENTS[name]).join(" ");
}
