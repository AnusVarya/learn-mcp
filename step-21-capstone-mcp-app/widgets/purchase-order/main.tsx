import { useEffect, useRef, useState } from "react";
import { type Column, DataTable } from "../shared/data-table";
import { formatCount, formatDay, formatMoney } from "../shared/format";
import { ask, canAsk, canCallTools, newRequestKey, tellModel } from "../shared/host";
import { mountWidget } from "../shared/mount";
import { Notice } from "../shared/panel";
import { resultText, type ToolResult, useToolResult } from "../shared/use-tool-result";
import { asOrder, canReceive, managerStep, type Order, reminderNote, STATUS_WORDS, STEPS, stepsDone } from "./data";
import "./purchase-order.css";

// PurchaseOrderCard: get_purchase_order's result. Staff can book everything
// outstanding as arrived, after a second press. Approving and sending are
// asked for in the chat, where the server's confirmation can be answered.

function PurchaseOrderCard() {
  const { app, error, result, cancelled } = useToolResult("PurchaseOrderCard");
  const [order, setOrder] = useState<Order | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const requestKey = useRef<string | null>(null);

  useEffect(() => {
    setOrder(result && !result.isError ? asOrder(result.structuredContent) : null);
    setConfirming(false);
    setActionError(null);
    requestKey.current = null;
  }, [result]);

  if (error) return <Notice tone="error">This card couldn't connect to the chat.</Notice>;
  if (cancelled) return <Notice>The request was cancelled.</Notice>;
  if (!result) return <Notice>Loading the order…</Notice>;
  if (result.isError) return <Notice tone="error">{resultText(result) || "get_purchase_order failed."}</Notice>;
  if (!order) return <Notice tone="error">The order came back in a shape this card can't show.</Notice>;

  const money = (amount: number) => formatMoney(amount, order.currency);
  const next = managerStep(order);

  async function receive() {
    if (!app || !order) return;
    setBusy(true);
    setActionError(null);
    requestKey.current ??= newRequestKey();
    try {
      const reply: ToolResult = await app.callServerTool({
        name: "receive_purchase_order",
        arguments: { po_number: order.po_number, request_key: requestKey.current },
      });
      const after = reply.isError ? null : asOrder(reply.structuredContent);
      if (!after) return setActionError(reply.isError ? resultText(reply) : "The reply couldn't be shown.");
      setOrder({ ...after, viewer_can_manage: order.viewer_can_manage });
      setConfirming(false);
      await tellModel(app, `The user booked the delivery for purchase order ${after.po_number} from its card.`);
    } catch {
      setActionError("The connection dropped. Press again: the same delivery won't be booked twice.");
    } finally {
      setBusy(false);
    }
  }

  const columns: Column<Order["lines"][number]>[] = [
    {
      header: "Product",
      cell: (l) => (
        <>
          {l.name}
          <span className="muted small mono sku">{l.sku}</span>
        </>
      ),
    },
    { header: "Arrived", cell: (l) => `${formatCount(l.received)} of ${formatCount(l.quantity)}`, headerClassName: "num", className: "num nowrap" },
    { header: "Amount", cell: (l) => money(l.quantity * l.unit_cost), headerClassName: "num", className: "num nowrap" },
  ];

  return (
    <div className="widget po">
      <div className="po-head">
        <div>
          <h2>Purchase order {order.po_number}</h2>
          <div className="muted">{order.supplier}</div>
        </div>
        <span className={`badge ${order.overdue || order.status === "cancelled" ? "bad" : ""}`}>
          {order.overdue ? "Overdue" : STATUS_WORDS[order.status]}
        </span>
      </div>
      {order.status !== "cancelled" && (
        <ol className="steps" aria-label={STATUS_WORDS[order.status]}>
          {STEPS.map((step, i) => (
            <li key={step} className={i < stepsDone(order.status) ? "done" : ""}>
              {step}
            </li>
          ))}
        </ol>
      )}
      <p className="muted small">
        Expected {formatDay(order.expected_date)}
        {order.self_approved ? " · approved by the person who made it" : ""}
        {order.cancel_reason ? ` · cancelled: ${order.cancel_reason}` : ""}
      </p>
      <DataTable title="Order lines" data={{ columns, rows: order.lines, rowKey: (l) => l.sku, footer: ["Total", "", money(order.total)] }} />
      {reminderNote(order) && <p className="muted small">{reminderNote(order)}</p>}
      {order.notes && <p className="muted">{order.notes}</p>}
      {actionError && <p className="error">{actionError}</p>}
      <div className="actions">
        {canReceive(order) && canCallTools(app) && !confirming && (
          <button type="button" onClick={() => setConfirming(true)}>
            Receive delivery…
          </button>
        )}
        {confirming && (
          <>
            <span>Has everything still outstanding arrived?</span>
            <button type="button" className="primary" disabled={busy} onClick={receive}>
              {busy ? "Booking…" : "Yes, add to stock"}
            </button>
            <button type="button" disabled={busy} onClick={() => setConfirming(false)}>
              No
            </button>
          </>
        )}
        {next && app && canAsk(app) && !confirming && (
          <button type="button" className="primary" onClick={() => ask(app, next.message)}>
            {next.label}
          </button>
        )}
      </div>
      {confirming && <p className="muted small">If only part arrived, say what did in the chat.</p>}
    </div>
  );
}

mountWidget(PurchaseOrderCard);
