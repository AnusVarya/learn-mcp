// One headline number. For more than one number per row, use DataTable; to
// compare many values by eye, use Chart.

import type { ReactNode } from "react";
import { Panel, type PanelProps } from "./panel";

export type KpiData = {
  /** Above the number, when the title isn't drawn. */
  label?: string;
  /** Already formatted, such as "Rs 12,345". */
  value: string;
  /** Under the number: what it covers. */
  detail?: ReactNode;
};

export function KpiCard({ data, ...panel }: PanelProps & { data: KpiData }) {
  return (
    <Panel {...panel}>
      <div className="kpi">
        {data.label && <div className="muted small">{data.label}</div>}
        <div className="kpi-value">{data.value}</div>
        {data.detail && <div className="muted">{data.detail}</div>}
      </div>
    </Panel>
  );
}
