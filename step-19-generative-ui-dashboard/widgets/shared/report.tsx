// A finished, titled document about one period: a headline number, then
// sections of charts. For one question, use a single KpiCard, Chart or
// DataTable instead.

import type { ReactNode } from "react";
import type { Bar } from "./bar";
import { Chart, type ChartKind } from "./charts";
import { KpiCard, type KpiData } from "./kpi-card";
import { Panel, type PanelProps } from "./panel";

export type ReportData = {
  /** Beside the title: the period the report covers. */
  period: string;
  /** Missing while the report is still being made. */
  total?: KpiData;
  sections: { title: string; chartTitle: string; kind: ChartKind; bars: Bar[] }[];
  /** Said instead of the sections when there's nothing to chart. */
  note?: string;
};

export function Report({
  data,
  format,
  children,
  title,
  state,
  message,
}: PanelProps & { data: ReportData; format: (value: number) => string; children?: ReactNode }) {
  // The report draws its own heading, with the period beside it.
  return (
    <Panel title={title} state={state} message={message}>
      <div className="report-heading">
        <span className="report-title">{title}</span>
        <span className="muted">{data.period}</span>
      </div>
      {children}
      {data.total && (
        <div className="report-total">
          <KpiCard title="Total revenue" data={data.total} />
        </div>
      )}
      {data.note && <p className="muted">{data.note}</p>}
      {data.sections.map((section) => (
        <div key={section.title}>
          <h2 className="panel-title">{section.title}</h2>
          <Chart title={section.chartTitle} kind={section.kind} data={section.bars} format={format} />
        </div>
      ))}
    </Panel>
  );
}
