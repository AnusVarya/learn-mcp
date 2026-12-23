import { useEffect, useState } from "react";
import { Chart } from "../shared/charts";
import { DataTable } from "../shared/data-table";
import { formatPkrCompact } from "../shared/format";
import { KpiCard } from "../shared/kpi-card";
import { mountWidget } from "../shared/mount";
import { Notice, Panel } from "../shared/panel";
import { resultText, type ToolResult, useToolResult } from "../shared/use-tool-result";
import "./dashboard.css";
import { asDashboard, barsOf, type Dashboard, formatCell, kpiOf, type Panel as PanelData, type Period, PERIOD_LABELS } from "./data";

// Dashboard: the panels show_dashboard filled, drawn with the component
// library. The KPI cards sit side by side, everything else one under another,
// in the order the model asked for. The period buttons call show_dashboard
// again with the same panels, through the host, with the user's own token.

function DashboardWidget() {
  const { app, error, result, input, cancelled } = useToolResult("Dashboard");
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [loading, setLoading] = useState<Period | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);

  useEffect(() => {
    setDashboard(result && !result.isError ? asDashboard(result.structuredContent) : null);
    setSwitchError(null);
  }, [result]);

  const canSwitch = Boolean(app?.getHostCapabilities()?.serverTools);

  async function switchTo(period: Period) {
    if (!app || !dashboard || period === dashboard.period.name) return;
    setLoading(period);
    setSwitchError(null);
    try {
      const next: ToolResult = await app.callServerTool({ name: "show_dashboard", arguments: { panels: input.panels, period } });
      const shown = next.isError ? null : asDashboard(next.structuredContent);
      if (!shown) {
        setSwitchError(next.isError ? resultText(next) : "The dashboard came back in a shape this widget can't show.");
        return;
      }
      setDashboard(shown);
      if (app.getHostCapabilities()?.updateModelContext) {
        // Only dates and numbers: no names people typed.
        const headline = shown.panels
          .filter((p) => p.kpi)
          .map((p) => `${p.title}: ${p.kpi!.value}`)
          .join(", ");
        await app
          .updateModelContext({
            content: [
              {
                type: "text",
                text: `The user changed the dashboard to ${shown.period.from} to ${shown.period.to}.${headline ? ` ${headline}.` : ""}`,
              },
            ],
          })
          .catch(() => {}); // context is a nicety; the dashboard already changed
      }
    } catch {
      setSwitchError("Couldn't load that period. Check your connection and try again.");
    } finally {
      setLoading(null);
    }
  }

  if (error) return <Notice tone="error">This dashboard couldn't connect to the chat.</Notice>;
  if (cancelled) return <Notice>The request was cancelled.</Notice>;
  if (!result) return <Notice>Loading the dashboard…</Notice>;
  if (result.isError) return <Notice tone="error">{resultText(result) || "show_dashboard failed."}</Notice>;
  if (!dashboard) return <Notice tone="error">The dashboard came back in a shape this widget can't show.</Notice>;

  const kpis = dashboard.panels.filter((p) => p.type === "kpi");
  const others = dashboard.panels.filter((p) => p.type !== "kpi");

  return (
    <div className="widget dashboard">
      <p className="muted range">
        {dashboard.period.from} to {dashboard.period.to}
      </p>
      {canSwitch && Array.isArray(input.panels) && (
        <div className="periods" role="group" aria-label="Period">
          {(Object.keys(PERIOD_LABELS) as Period[]).map((period) => (
            <button
              key={period}
              type="button"
              aria-pressed={period === dashboard.period.name}
              disabled={loading !== null}
              onClick={() => switchTo(period)}
            >
              {loading === period ? "…" : PERIOD_LABELS[period]}
            </button>
          ))}
        </div>
      )}
      {switchError && <p className="error">{switchError}</p>}
      {kpis.length > 0 && (
        <div className="kpis">
          {kpis.map((panel, i) => (
            <KpiCard
              key={i}
              title={panel.title}
              showTitle
              state={panel.state}
              message={panel.message}
              data={panel.kpi ? kpiOf(panel.kpi) : { value: "" }}
            />
          ))}
        </div>
      )}
      {others.map((panel, i) => (
        <OnePanel key={i} panel={panel} />
      ))}
    </div>
  );
}

/** A chart or a table, or why there's neither. */
function OnePanel({ panel }: { panel: PanelData }) {
  const shared = { title: panel.title, showTitle: true, state: panel.state, message: panel.message };
  const note = panel.note && <p className="muted small">{panel.note}</p>;
  if (panel.chart) {
    return (
      <>
        <Chart {...shared} kind={panel.chart.style} data={barsOf(panel.chart)} format={formatPkrCompact} />
        {note}
      </>
    );
  }
  if (panel.table) {
    const { columns, rows } = panel.table;
    return (
      <>
        <DataTable
          {...shared}
          data={{
            columns: columns.map((column, i) => ({
              header: column.label,
              cell: (row: Array<string | number>) => formatCell(row[i] ?? "", column.format),
              headerClassName: column.format === "text" ? undefined : "num",
              className: column.format === "text" ? undefined : "num nowrap",
            })),
            rows,
            rowKey: (_row, index) => index,
          }}
        />
        {note}
      </>
    );
  }
  return (
    <>
      <Panel {...shared}>{null}</Panel>
      {note}
    </>
  );
}

mountWidget(DashboardWidget);
