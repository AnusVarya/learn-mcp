import { useEffect, useState } from "react";
import { formatCount, formatPkr } from "../shared/format";
import { mountWidget } from "../shared/mount";
import { resultText, type ToolResult, useToolResult } from "../shared/use-tool-result";
import "./orders-table.css";

// OrdersTable: shows list_orders' result as a table in the chat.
//
// It reads the tool's structuredContent (the typed output in
// src/tools/list-orders.ts), never its text, which is written for the model.
// It holds no data of its own and never names a company: every row comes from
// a list_orders call made with the signed-in user's token, so the server has
// already scoped it to their company.

type Order = {
  order_id: string;
  order_date: string;
  customer: string;
  city: string;
  lines: number;
  units: number;
  total: number;
};

type Page = { orders: Order[]; totalMatching: number | null; nextCursor: string | null };

// The widget bundles no zod, to stay small, so it checks the shape by hand.
// A host that passed something else gets a clear message, not a broken table.
function asPage(value: unknown): Page | null {
  if (typeof value !== "object" || value === null) return null;
  const page = value as Partial<Page>;
  if (!Array.isArray(page.orders)) return null;
  return {
    orders: page.orders,
    totalMatching: typeof page.totalMatching === "number" ? page.totalMatching : null,
    nextCursor: typeof page.nextCursor === "string" ? page.nextCursor : null,
  };
}

// The filters list_orders was called with. A cursor only works with the same
// filters (the server refuses it otherwise), so the next page repeats them.
const FILTERS = ["from", "to", "customer", "product", "limit"] as const;
function filtersOf(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(FILTERS.filter((key) => input[key] !== undefined).map((key) => [key, input[key]]));
}

// Dates arrive as YYYY-MM-DD. Read them as UTC so no time zone moves the day.
const day = new Intl.DateTimeFormat("en-PK", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const formatDate = (isoDate: string) => {
  const date = new Date(`${isoDate}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? isoDate : day.format(date);
};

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

  if (error) return <p className="widget error">This table couldn't connect to the chat.</p>;
  if (cancelled) return <p className="widget muted">The request was cancelled.</p>;
  if (!result) return <p className="widget muted">Loading orders…</p>;
  if (result.isError) return <p className="widget error">{resultText(result) || "list_orders failed."}</p>;
  if (!asPage(result.structuredContent)) {
    return <p className="widget error">The orders came back in a shape this table can't show.</p>;
  }
  if (orders.length === 0) return <p className="widget muted">No orders match these filters.</p>;

  const summary =
    totalMatching === null
      ? `${formatCount(orders.length)} orders`
      : `${formatCount(orders.length)} of ${formatCount(totalMatching)} orders`;

  return (
    <div className="widget orders">
      <p className="summary muted">{summary}, newest first</p>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th scope="col">Date</th>
              <th scope="col">Order</th>
              <th scope="col">Customer</th>
              <th scope="col" className="city">City</th>
              <th scope="col" className="num">Products</th>
              <th scope="col" className="num">Units</th>
              <th scope="col" className="num">Total</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((order) => (
              <tr key={order.order_id}>
                <td className="nowrap">{formatDate(order.order_date)}</td>
                <td className="nowrap mono">{order.order_id}</td>
                <td>{order.customer}</td>
                <td className="city">{order.city}</td>
                <td className="num">{formatCount(order.lines)}</td>
                <td className="num">{formatCount(order.units)}</td>
                <td className="num nowrap">{formatPkr(order.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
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
