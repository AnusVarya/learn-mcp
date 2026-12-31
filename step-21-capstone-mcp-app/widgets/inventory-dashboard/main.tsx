import { Chart } from "../shared/charts";
import { formatCount, formatDay, formatMoney } from "../shared/format";
import { ask, canAsk } from "../shared/host";
import { KpiCard } from "../shared/kpi-card";
import { mountWidget } from "../shared/mount";
import { Notice } from "../shared/panel";
import { resultText, useToolResult } from "../shared/use-tool-result";
import { asDashboard, askAbout, KIND_WORDS, movementBars } from "./data";
import "./inventory-dashboard.css";

// InventoryDashboard: show_inventory_dashboard's result. An item under "Needs
// attention" can be pressed to ask the model for that order or product.

function InventoryDashboard() {
  const { app, error, result, cancelled } = useToolResult("InventoryDashboard");

  if (error) return <Notice tone="error">This dashboard couldn't connect to the chat.</Notice>;
  if (cancelled) return <Notice>The request was cancelled.</Notice>;
  if (!result) return <Notice>Loading the dashboard…</Notice>;
  if (result.isError) return <Notice tone="error">{resultText(result) || "show_inventory_dashboard failed."}</Notice>;
  const data = asDashboard(result.structuredContent);
  if (!data) return <Notice tone="error">The dashboard came back in a shape this widget can't show.</Notice>;

  const moved = data.movement.some((w) => w.units_in > 0 || w.units_out > 0);
  const kpis = [
    {
      title: "Stock value",
      value: formatMoney(data.stock_value, data.currency),
      detail: data.unpriced_products > 0 ? `${data.unpriced_products} unpriced product(s) left out` : "At supplier prices",
    },
    { title: "Low products", value: formatCount(data.low_products), detail: "At or below reorder point" },
    { title: "To approve", value: formatCount(data.awaiting_approval), detail: "Draft orders" },
    { title: "Open orders", value: formatCount(data.open_orders), detail: `${formatCount(data.overdue_orders)} late` },
  ];

  return (
    <div className="widget dash">
      <div className="kpis">
        {kpis.map((k) => (
          <KpiCard key={k.title} title={k.title} showTitle data={{ value: k.value, detail: k.detail }} />
        ))}
      </div>

      <h2 className="panel-title">Needs attention</h2>
      {data.attention.length === 0 ? (
        <p className="muted">Nothing is late, waiting or low.</p>
      ) : (
        <ul className="attention">
          {data.attention.map((item) => (
            <li key={`${item.kind}-${item.po_number ?? item.sku}`}>
              <span className={`badge ${item.kind === "overdue" ? "bad" : "warn"}`}>{KIND_WORDS[item.kind]}</span>
              <span className="what">
                {item.title}
                <span className="muted small">{item.detail}</span>
              </span>
              {app && canAsk(app) && (
                <button type="button" aria-label={`Open ${item.title}`} onClick={() => ask(app, askAbout(item))}>
                  Open
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {data.more_attention > 0 && <p className="muted small">And {data.more_attention} more.</p>}

      {moved ? (
        <div className="charts">
          {(["units_out", "units_in"] as const).map((side) => (
            <Chart
              key={side}
              title={side === "units_out" ? "Units out by week" : "Units received by week"}
              showTitle
              kind="columns"
              data={movementBars(data.movement, side, formatDay)}
              format={formatCount}
            />
          ))}
        </div>
      ) : (
        <p className="muted small">No receipts or issues in the last {data.movement.length} weeks.</p>
      )}
    </div>
  );
}

mountWidget(InventoryDashboard);
