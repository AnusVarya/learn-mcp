import { useEffect, useState } from "react";
import { type Column, DataTable } from "../shared/data-table";
import { formatCount } from "../shared/format";
import { ask, canAsk, canCallTools } from "../shared/host";
import { mountWidget } from "../shared/mount";
import { Notice } from "../shared/panel";
import { resultText, type ToolResult, useToolResult } from "../shared/use-tool-result";
import { asPage, type Row, statusOf } from "./data";
import "./stock-table.css";

// StockTable: get_stock_levels' result. "Load more" calls the same tool again
// through the host; "Reorder" asks the model to open the reorder form.

const COLUMNS: Column<Row>[] = [
  {
    header: "Product",
    cell: (r) => (
      <>
        {r.name}
        <span className="muted small mono sku">{r.sku}</span>
      </>
    ),
  },
  { header: "On hand", cell: (r) => `${formatCount(r.on_hand)} ${r.unit}`, headerClassName: "num", className: "num nowrap" },
  { header: "On order", cell: (r) => (r.on_order ? formatCount(r.on_order) : "–"), headerClassName: "num", className: "num" },
  { header: "Reorder at", cell: (r) => formatCount(r.reorder_point), headerClassName: "num wide", className: "num wide" },
  { header: "Status", cell: (r) => <span className={`badge ${statusOf(r) === "Low" ? "bad" : statusOf(r) === "On order" ? "warn" : ""}`}>{statusOf(r)}</span> },
];

function StockTable() {
  const { app, error, result, input, cancelled } = useToolResult("StockTable");
  const [rows, setRows] = useState<Row[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    const page = result && !result.isError ? asPage(result.structuredContent) : null;
    setRows(page?.products ?? []);
    setCursor(page?.next_cursor ?? null);
    setLoadError(null);
  }, [result]);

  if (error) return <Notice tone="error">This table couldn't connect to the chat.</Notice>;
  if (cancelled) return <Notice>The request was cancelled.</Notice>;
  if (!result) return <Notice>Loading stock…</Notice>;
  if (result.isError) return <Notice tone="error">{resultText(result) || "get_stock_levels failed."}</Notice>;
  if (!asPage(result.structuredContent)) return <Notice tone="error">The stock came back in a shape this table can't show.</Notice>;
  if (rows.length === 0) return <Notice>{input.low_only ? "Nothing is low." : "No products yet."}</Notice>;

  const low = rows.filter((r) => statusOf(r) === "Low").length;

  async function loadMore() {
    if (!app || !cursor) return;
    setLoading(true);
    setLoadError(null);
    try {
      const next: ToolResult = await app.callServerTool({ name: "get_stock_levels", arguments: { ...input, cursor } });
      const page = next.isError ? null : asPage(next.structuredContent);
      if (!page) return setLoadError(next.isError ? resultText(next) : "The next page couldn't be shown.");
      setRows((current) => [...current, ...page.products]);
      setCursor(page.next_cursor);
    } catch {
      setLoadError("Couldn't load more. Check your connection and try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="widget stock">
      <p className="muted summary">
        {formatCount(rows.length)} {input.low_only ? "low product(s)" : "product(s)"}
        {low > 0 && !input.low_only ? ` · ${formatCount(low)} need ordering` : ""}
      </p>
      <DataTable title="Stock levels" scroll data={{ columns: COLUMNS, rows, rowKey: (r) => r.sku }} />
      {loadError && <p className="error">{loadError}</p>}
      <div className="actions">
        {cursor && canCallTools(app) && (
          <button type="button" onClick={loadMore} disabled={loading}>
            {loading ? "Loading…" : "Load more"}
          </button>
        )}
        {low > 0 && app && canAsk(app) && (
          <button type="button" className="primary" onClick={() => ask(app, "Open the reorder form for what is low.")}>
            Reorder
          </button>
        )}
      </div>
    </div>
  );
}

mountWidget(StockTable);
