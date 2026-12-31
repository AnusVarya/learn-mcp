import { type FormEvent, useEffect, useRef, useState } from "react";
import { type Column, DataTable } from "../shared/data-table";
import { Field, Form } from "../shared/form";
import { formatCount, formatDay, formatMoney } from "../shared/format";
import { canCallTools, newRequestKey, tellModel } from "../shared/host";
import { KpiCard } from "../shared/kpi-card";
import { mountWidget } from "../shared/mount";
import { Notice } from "../shared/panel";
import { resultText, type ToolResult, useToolResult } from "../shared/use-tool-result";
import { asOptions, type Line, MAX_LINES, type Options, orderTotal, problems, startingForm, suggestedLines } from "./data";
import "./reorder-form.css";

// ReorderForm: opened by open_reorder_form. The user picks a supplier, edits
// the lines and presses the button; the widget then calls
// create_purchase_order through the host, with the user's own sign-in. It
// sends no company or price: the server takes both from its own records.

type Created = { po_number: number; status: string; total: number; currency: string | null; expected_date: string; supplier: string };

function ReorderForm() {
  const { app, error, result, cancelled } = useToolResult("ReorderForm");
  const [options, setOptions] = useState<Options | null>(null);
  const [supplierName, setSupplierName] = useState("");
  const [lines, setLines] = useState<Line[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [created, setCreated] = useState<Created | null>(null);
  // The same order keeps the same request_key, so sending it again is safe.
  const sent = useRef<{ order: string; key: string } | null>(null);

  useEffect(() => {
    const next = result && !result.isError ? asOptions(result.structuredContent) : null;
    setOptions(next);
    if (next) {
      const start = startingForm(next);
      setSupplierName(start.supplier);
      setLines(start.lines);
    }
    setCreated(null);
    setSubmitError(null);
  }, [result]);

  if (error) return <Notice tone="error">This form couldn't connect to the chat.</Notice>;
  if (cancelled) return <Notice>The request was cancelled.</Notice>;
  if (!result) return <Notice>Opening the reorder form…</Notice>;
  if (result.isError) return <Notice tone="error">{resultText(result) || "open_reorder_form failed."}</Notice>;
  if (!options) return <Notice tone="error">The form's lists came back in a shape it can't show.</Notice>;
  if (options.suppliers.length === 0) return <Notice>No supplier has a price for any product yet, so there's nothing to order.</Notice>;

  const money = (amount: number) => formatMoney(amount, options.currency);
  const supplier = options.suppliers.find((s) => s.name === supplierName);
  const found = problems(supplier, lines);
  const chosen = lines.map((l) => l.sku).filter(Boolean);

  if (created) {
    return (
      <div className="widget reorder">
        <p>
          Draft <strong>purchase order {created.po_number}</strong> to {created.supplier} for {formatMoney(created.total, created.currency)}, expected{" "}
          {formatDay(created.expected_date)}.
        </p>
        <p className="muted">It waits for a manager's approval. Nothing has been sent to the supplier.</p>
      </div>
    );
  }

  const setLine = (index: number, change: Partial<Line>) =>
    setLines((current) => current.map((line, i) => (i === index ? { ...line, ...change } : line)));

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!app || !supplier || submitting || found.length > 0) return;
    const order = { supplier: supplier.name, lines: lines.map((l) => ({ sku: l.sku, quantity: Number(l.quantity) })) };
    const fingerprint = JSON.stringify(order);
    if (sent.current?.order !== fingerprint) sent.current = { order: fingerprint, key: newRequestKey() };
    setSubmitting(true);
    setSubmitError(null);
    try {
      const reply: ToolResult = await app.callServerTool({
        name: "create_purchase_order",
        arguments: { ...order, request_key: sent.current.key },
      });
      const made = reply.isError ? null : (reply.structuredContent as Created | undefined);
      if (!made || typeof made.po_number !== "number") {
        setSubmitError(reply.isError ? resultText(reply) : "The reply came back in a shape this form can't show.");
        return;
      }
      setCreated(made);
      await tellModel(app, `Draft purchase order ${made.po_number} was created from the reorder form, total ${money(made.total)}.`);
    } catch {
      setSubmitError("The connection dropped. Press the button again: the same order won't be made twice.");
    } finally {
      setSubmitting(false);
    }
  }

  const columns: Column<Line>[] = [
    {
      header: "Product",
      cell: (line, index) => {
        const product = supplier?.products.find((p) => p.sku === line.sku);
        return (
          <>
            <select aria-label={`Product on line ${index + 1}`} value={line.sku} onChange={(e) => setLine(index, { sku: e.target.value })}>
              <option value="">Choose a product…</option>
              {supplier?.products.map((p) => (
                <option key={p.sku} value={p.sku} disabled={p.sku !== line.sku && chosen.includes(p.sku)}>
                  {p.name} · {money(p.unit_cost)}
                </option>
              ))}
            </select>
            {product && (
              <span className="muted small stock-now">
                {formatCount(product.on_hand)} on hand · {formatCount(product.on_order)} on order ·{" "}
                {product.on_draft > 0 ? `${formatCount(product.on_draft)} on a draft · ` : ""}reorder at {formatCount(product.reorder_point)}
              </span>
            )}
          </>
        );
      },
    },
    {
      header: "Qty",
      headerClassName: "num",
      className: "num",
      cell: (line, index) => (
        <input
          aria-label={`Quantity on line ${index + 1}`}
          type="number"
          inputMode="numeric"
          min={1}
          step={1}
          value={line.quantity}
          onChange={(e) => setLine(index, { quantity: e.target.value })}
        />
      ),
    },
    {
      header: "Amount",
      headerClassName: "num wide",
      className: "num nowrap wide",
      cell: (line) => (line.sku ? money(orderTotal(supplier, [line])) : "–"),
    },
    {
      header: <span className="visually-hidden">Remove</span>,
      cell: (_line, index) => (
        <button
          type="button"
          aria-label={`Remove line ${index + 1}`}
          disabled={lines.length === 1}
          onClick={() => setLines((current) => current.filter((_, i) => i !== index))}
        >
          ×
        </button>
      ),
    },
  ];

  const usable = canCallTools(app) && options.currency !== null;

  return (
    <div className="widget reorder">
      <Form
        title="New purchase order"
        onSubmit={submit}
        data={{
          submitLabel: submitting ? "Creating…" : "Create draft order",
          canSubmit: usable && !submitting && found.length === 0,
          error: submitError,
          notice: !canCallTools(app)
            ? "This chat app can't submit a form. Tell the assistant the order instead."
            : options.currency === null
              ? "A manager needs to set the company's currency and time zone before orders can be made."
              : null,
          hint: found[0],
        }}
      >
        <Field label="Supplier">
          <select
            value={supplierName}
            onChange={(e) => {
              setSupplierName(e.target.value);
              const next = options.suppliers.find((s) => s.name === e.target.value);
              const start = next ? suggestedLines(next) : [];
              setLines(start.length > 0 ? start : [{ sku: "", quantity: "1" }]);
            }}
          >
            {options.suppliers.map((s) => (
              <option key={s.name} value={s.name}>
                {s.name} · {s.lead_time_days} day(s) to deliver
              </option>
            ))}
          </select>
        </Field>

        <div className="lines">
          <DataTable title="Order lines" data={{ columns, rows: lines, rowKey: (_line, index) => index }} />
        </div>
        {options.more && <p className="muted small">Not every supplier price is listed.</p>}

        <div className="actions">
          <button
            type="button"
            disabled={!supplier || lines.length >= Math.min(MAX_LINES, supplier.products.length)}
            onClick={() => setLines((current) => [...current, { sku: "", quantity: "1" }])}
          >
            Add a product
          </button>
          <KpiCard title="Total" data={{ label: "Total", value: money(orderTotal(supplier, lines)) }} />
        </div>
      </Form>
    </div>
  );
}

mountWidget(ReorderForm);
