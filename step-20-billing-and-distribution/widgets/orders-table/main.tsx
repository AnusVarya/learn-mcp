import { useEffect, useState } from "react";
import { type Column, DataTable } from "../shared/data-table";
import { formatCount, formatPkr } from "../shared/format";
import { mountWidget } from "../shared/mount";
import { Notice } from "../shared/panel";
import { resultText, type ToolResult, useToolResult } from "../shared/use-tool-result";
import "./orders-table.css";
import { type Order, asPage, filtersOf, formatDate } from "./data";

// OrdersTable: shows list_orders' result as a table in the chat.
//
// It reads the tool's structuredContent (the typed output in
// src/tools/list-orders.ts), never its text, which is written for the model.
// It holds no data of its own and never names a company: every row comes from
// a list_orders call made with the signed-in user's token, so the server has
// already scoped it to their company.

const COLUMNS: Column<Order>[] = [
  { header: "Date", cell: (o) => formatDate(o.order_date), className: "nowrap" },
  { header: "Order", cell: (o) => o.order_id, className: "nowrap mono" },
  { header: "Customer", cell: (o) => o.customer },
  { header: "City", cell: (o) => o.city, headerClassName: "city", className: "city" },
  { header: "Products", cell: (o) => formatCount(o.lines), headerClassName: "num", className: "num" },
  { header: "Units", cell: (o) => formatCount(o.units), headerClassName: "num", className: "num" },
  { header: "Total", cell: (o) => formatPkr(o.total), headerClassName: "num", className: "num nowrap" },
];

function OrdersTable() {
  const { app, error, result, input, cancelled } = useToolResult("OrdersTable");
  const [orders, setOrders] = useState<Order[]>([]);
  const [totalMatching, setTotalMatching] = useState<number | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // A new result from the model replaces the table (for example, new filters).
  useEffect(() => {
    const page = result && !result.isError ? asPage(result.structuredContent) : null;
    setOrders(page?.orders ?? []);
    setTotalMatching(page?.totalMatching ?? null);
    setCursor(page?.nextCursor ?? null);
    setLoadError(null);
  }, [result]);

  // Only offer "Load more" where the host lets a widget call the server's tools.
  const canLoadMore = Boolean(app?.getHostCapabilities()?.serverTools);

  async function loadMore() {
    if (!app || !cursor) return;
    setLoading(true);
    setLoadError(null);
    try {
      // Through the host, back to our /mcp endpoint with the user's own token:
      // the server checks the sign-in and the company again for this call.
      const next: ToolResult = await app.callServerTool({
        name: "list_orders",
        arguments: { ...filtersOf(input), cursor },
      });
      const page = next.isError ? null : asPage(next.structuredContent);
      if (!page) {
        setLoadError(next.isError ? resultText(next) : "The next page came back in a shape this table can't show.");
        return;
      }
      const shown = orders.length + page.orders.length;
      setOrders((current) => [...current, ...page.orders]);
      setCursor(page.nextCursor);
      // Tell the model, quietly, what the user now sees, so a follow-up
      // question ("which of these is biggest?") covers the rows they loaded.
      if (app.getHostCapabilities()?.updateModelContext) {
        await app
          .updateModelContext({
            content: [
              {
                type: "text",
                text:
                  `The user loaded more orders in the orders table: it now shows ${shown}` +
                  `${totalMatching === null ? "" : ` of ${totalMatching}`} orders, newest first.`,
              },
            ],
          })
          .catch(() => {}); // context is a nicety; the table already updated
      }
    } catch {
      setLoadError("Couldn't load more orders. Check your connection and try again.");
    } finally {
      setLoading(false);
    }
  }

  if (error) return <Notice tone="error">This table couldn't connect to the chat.</Notice>;
  if (cancelled) return <Notice>The request was cancelled.</Notice>;
  if (!result) return <Notice>Loading orders…</Notice>;
  if (result.isError) return <Notice tone="error">{resultText(result) || "list_orders failed."}</Notice>;
  if (!asPage(result.structuredContent)) return <Notice tone="error">The orders came back in a shape this table can't show.</Notice>;
  if (orders.length === 0) return <Notice>No orders match these filters.</Notice>;

  const summary =
    totalMatching === null
      ? `${formatCount(orders.length)} orders`
      : `${formatCount(orders.length)} of ${formatCount(totalMatching)} orders`;

  return (
    <div className="widget orders">
      <p className="summary muted">{summary}, newest first</p>
      <DataTable title="Orders, newest first" scroll data={{ columns: COLUMNS, rows: orders, rowKey: (o) => o.order_id }} />
      {loadError && <p className="error">{loadError}</p>}
      {cursor && canLoadMore ? (
        <button type="button" onClick={loadMore} disabled={loading}>
          {loading ? "Loading…" : "Load more"}
        </button>
      ) : cursor ? (
        <p className="muted">There are more orders: ask for the next page.</p>
      ) : null}
    </div>
  );
}

mountWidget(OrdersTable);
