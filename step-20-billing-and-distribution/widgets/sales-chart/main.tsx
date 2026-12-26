import { useEffect, useState } from "react";
import { Chart } from "../shared/charts";
import { formatCount, formatMonth, formatPkr, formatPkrCompact } from "../shared/format";
import { KpiCard } from "../shared/kpi-card";
import { mountWidget } from "../shared/mount";
import { Notice } from "../shared/panel";
import { resultText, type ToolResult, useToolResult } from "../shared/use-tool-result";
import "./sales-chart.css";
import { GROUP_BYS, type GroupBy, type Summary, asSummary, LABELS, bars, describeRange } from "./data";

// SalesChart: shows get_sales_summary's result as a chart in the chat.
//
// Revenue by month is a column chart, oldest month on the left. Revenue by
// product or customer is a bar chart, biggest first, with the groups that
// didn't fit added up into one grey "other" bar, so the bars always add up
// to the total shown above them.
//
// The Month / Product / Customer buttons call get_sales_summary again through
// the host (app.callServerTool), with the model's dates and limit. Like every
// widget call, it reaches /mcp with the user's own token, so the server
// checks the sign-in and scopes the totals to their company again.


function SalesChart() {
  const { app, error, result, input, cancelled } = useToolResult("SalesChart");
  const [summary, setSummary] = useState<Summary | null>(null);
  const [loading, setLoading] = useState<GroupBy | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);

  // A new result from the model replaces the chart.
  useEffect(() => {
    setSummary(result && !result.isError ? asSummary(result.structuredContent) : null);
    setSwitchError(null);
  }, [result]);

  // Only offer the buttons where the host lets a widget call the server's tools.
  const canSwitch = Boolean(app?.getHostCapabilities()?.serverTools);

  async function switchTo(groupBy: GroupBy) {
    if (!app || !summary || groupBy === summary.group_by) return;
    setLoading(groupBy);
    setSwitchError(null);
    try {
      // The same dates and number of groups the model asked for; only group_by changes.
      const args: Record<string, unknown> = { group_by: groupBy };
      for (const key of ["from", "to", "limit"] as const) if (input[key] !== undefined) args[key] = input[key];
      const next: ToolResult = await app.callServerTool({ name: "get_sales_summary", arguments: args });
      const nextSummary = next.isError ? null : asSummary(next.structuredContent);
      if (!nextSummary) {
        setSwitchError(next.isError ? resultText(next) : "The totals came back in a shape this chart can't show.");
        return;
      }
      setSummary(nextSummary);
      // Tell the model, quietly, which chart the user is now looking at.
      if (app.getHostCapabilities()?.updateModelContext) {
        const top = nextSummary.groups[0];
        await app
          .updateModelContext({
            content: [
              {
                type: "text",
                text:
                  `The user switched the sales chart to revenue by ${groupBy} (${describeRange(nextSummary)}): ` +
                  `${formatPkr(nextSummary.total.revenue)} in all` +
                  (top && groupBy !== "month" ? `, led by ${top.group} at ${formatPkr(top.revenue)}.` : "."),
              },
            ],
          })
          .catch(() => {}); // context is a nicety; the chart already changed
      }
    } catch {
      setSwitchError("Couldn't load those totals. Check your connection and try again.");
    } finally {
      setLoading(null);
    }
  }

  if (error) return <Notice tone="error">This chart couldn't connect to the chat.</Notice>;
  if (cancelled) return <Notice>The request was cancelled.</Notice>;
  if (!result) return <Notice>Loading sales…</Notice>;
  if (result.isError) return <Notice tone="error">{resultText(result) || "get_sales_summary failed."}</Notice>;
  if (!summary) return <Notice tone="error">The totals came back in a shape this chart can't show.</Notice>;

  const title = `Revenue by ${summary.group_by}, ${describeRange(summary)}`;
  return (
    <div className="widget sales">
      <div className="header">
        <KpiCard
          title="Total revenue"
          data={{
            value: formatPkr(summary.total.revenue),
            detail: `${formatCount(summary.total.orders)} orders · ${formatCount(summary.total.units)} units · ${describeRange(summary)}`,
          }}
        />
        {canSwitch && (
          <div className="switch" role="group" aria-label="Show revenue by">
            {GROUP_BYS.map((g) => (
              <button
                key={g}
                type="button"
                aria-pressed={g === summary.group_by}
                disabled={loading !== null}
                onClick={() => switchTo(g)}
              >
                {loading === g ? "…" : LABELS[g]}
              </button>
            ))}
          </div>
        )}
      </div>
      {switchError && <p className="error">{switchError}</p>}
      <Chart
        title={title}
        kind={summary.group_by === "month" ? "columns" : "bars"}
        data={bars(summary)}
        format={formatPkrCompact}
        state={summary.groups.length === 0 ? "empty" : "ready"}
        message="No orders in this range."
      />
    </div>
  );
}

mountWidget(SalesChart);
