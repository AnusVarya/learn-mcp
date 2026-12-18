import { useEffect, useRef, useState } from "react";
import { type Bar, BarChart, ColumnChart } from "../shared/charts";
import { formatCount, formatMonth, formatPkr, formatPkrCompact } from "../shared/format";
import { mountWidget } from "../shared/mount";
import { resultText, type ToolResult, useToolResult } from "../shared/use-tool-result";
import "./task-status.css";

// TaskStatus: a sales report's card. It shows how far the report has got, and
// then the report.
//
// A widget can't call tasks/get: that's between the host and the server, and
// MCP Apps gives a widget only tool calls. So the card follows the report with
// get_report_status, whose run_id is the same ID as the task's. That also makes
// it work the same in a host without Tasks.
//
// What opens it, and what it's given:
//   - start_sales_report (or generate_sales_report without Tasks): the run_id,
//     at once. The card follows it from there.
//   - get_report_status: the report as it stands.
//   - generate_sales_report as a task: possibly nothing until the task is over,
//     and then the whole report. Until then the card looks up the user's latest
//     report, which is the one just started.
//
// Every call goes through the host with the user's own token, so the server
// scopes each answer to their company again.

type Month = { month: string; revenue: number };
type Ranked = { name: string; detail: string; revenue: number; share_percent: number };
type Summary = {
  total: { orders: number; units: number; revenue: number };
  by_month: Month[];
  top_products: Ranked[];
  top_customers: Ranked[];
};
type Report = {
  run_id: string;
  status: string;
  period_from: string;
  period_to: string;
  started_by_you: boolean;
  finished: boolean;
  current_step: string | null;
  pages_read: number;
  orders_to_read: number | null;
  error: string | null;
  summary: Summary | null;
  /** False when this came with the task's result, which says nothing about approval: worth one look. */
  checked: boolean;
};

// No zod in the widget (it would double its size), so check the shapes by hand.
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

function asSummary(value: unknown): Summary | null {
  if (!isObject(value) || !isObject(value.total)) return null;
  if (!Array.isArray(value.by_month) || !Array.isArray(value.top_products) || !Array.isArray(value.top_customers)) return null;
  return value as Summary;
}

/** Any of the three tools' results as a report, or null if it's something else. */
function asReport(value: unknown): Report | null {
  if (!isObject(value) || typeof value.run_id !== "string" || typeof value.period_from !== "string" || typeof value.period_to !== "string") return null;
  const base: Report = {
    run_id: value.run_id,
    status: "queued",
    period_from: value.period_from,
    period_to: value.period_to,
    started_by_you: true,
    finished: false,
    current_step: null,
    pages_read: 0,
    orders_to_read: null,
    error: null,
    summary: null,
    checked: true,
  };
  // get_report_status
  if (typeof value.status === "string") {
    return {
      ...base,
      status: value.status,
      started_by_you: value.started_by_you === true,
      finished: value.finished === true,
      current_step: typeof value.current_step === "string" ? value.current_step : null,
      pages_read: typeof value.pages_read === "number" ? value.pages_read : 0,
      orders_to_read: typeof value.orders_to_read === "number" ? value.orders_to_read : null,
      error: typeof value.error === "string" ? value.error : null,
      summary: asSummary(value.summary),
    };
  }
  // The task's result: the whole saved report.
  if (isObject(value.report)) {
    const { total, by_month, by_product, by_customer } = value.report;
    const top = (ranking: unknown) => (isObject(ranking) && Array.isArray(ranking.top) ? ranking.top.slice(0, 5) : null);
    const summary = asSummary({ total, by_month, top_products: top(by_product), top_customers: top(by_customer) });
    return summary && { ...base, status: "awaiting_approval", summary, checked: false };
  }
  // start_sales_report: it has only just been recorded.
  return base;
}

const PAGE_SIZE = 1_000; // orders per page, as in src/reports/steps.ts
const WORKING = new Set(["queued", "awaiting_confirmation", "running"]);

const FIRST_LOOK_MS = 2_500; // a tool's own result normally arrives before this
const POLL_MS = 5_000;
const SLOW_POLL_MS = 30_000;
const SLOW_AFTER_MS = 2 * 60_000; // most reports take under a minute; a question may wait for hours
const STOP_AFTER_MS = 60 * 60_000;
const MAX_FAILURES = 3;

function TaskStatus() {
  const { app, error, result, input, cancelled } = useToolResult("TaskStatus");
  const [report, setReport] = useState<Report | null>(null);
  const [stopped, setStopped] = useState(false);

  // A new result from the model replaces what the card shows.
  useEffect(() => {
    const given = result && !result.isError ? asReport(result.structuredContent) : null;
    if (given) setReport(given);
    setStopped(false);
  }, [result]);

  const canCall = Boolean(app?.getHostCapabilities()?.serverTools);
  // Some hosts may pass on the task handle itself, whose taskId is the run_id.
  const handle = (result as { taskId?: unknown } | null)?.taskId;
  const asked = typeof handle === "string" ? handle : input.run_id;
  const runId = report?.run_id ?? (typeof asked === "string" ? asked : undefined);
  // A request cancelled in the app still has a report to follow, until the card shows it as cancelled.
  const follow = !result?.isError && (report === null ? !cancelled : WORKING.has(report.status) || !report.checked);

  // Follow the report until it's ready or over. Each look is planned only
  // after the one before has answered, so slow answers can't pile up.
  useEffect(() => {
    if (!app || !canCall || !follow || stopped) return;
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    const began = Date.now();
    const plan = () => {
      timer = setTimeout(look, Date.now() - began < SLOW_AFTER_MS ? POLL_MS : SLOW_POLL_MS);
    };
    async function look() {
      // Nobody is watching: don't ask, only check again later.
      if (document.visibilityState !== "hidden") {
        try {
          const reply: ToolResult = await app!.callServerTool({ name: "get_report_status", arguments: runId ? { run_id: runId } : {} });
          if (over) return;
          const next = reply.isError ? null : asReport(reply.structuredContent);
          // Without an ID this is the user's latest report. Show it only if it
          // can be the one that was asked for.
          const right = next && (runId !== undefined || (next.started_by_you && !next.finished && (input.year === undefined || next.period_from === `${input.year}-01-01`)));
          if (right) {
            failures = 0;
            setReport(next);
          } else {
            failures++;
          }
        } catch {
          failures++;
        }
      }
      if (over) return;
      if (failures >= MAX_FAILURES || Date.now() - began > STOP_AFTER_MS) setStopped(true);
      else plan();
    }
    timer = setTimeout(look, FIRST_LOOK_MS);
    return () => {
      over = true;
      clearTimeout(timer);
    };
  }, [app, canCall, follow, stopped, runId, input]);

  // The card saw the report finish, but the model didn't. Tell it, quietly,
  // once, so it doesn't go on checking and can answer questions about it.
  const sawItWorking = useRef(false);
  useEffect(() => {
    if (!report) return;
    if (WORKING.has(report.status)) {
      sawItWorking.current = true;
      return;
    }
    if (!sawItWorking.current) return;
    sawItWorking.current = false;
    if (!app?.getHostCapabilities()?.updateModelContext) return;
    const which = `The sales report for ${report.period_from} to ${report.period_to} (run_id ${report.run_id})`;
    const text = report.summary
      ? `${which} is ready, and the user sees it in the report's card: ${formatPkr(report.summary.total.revenue)} from ${report.summary.total.orders} orders. ` +
        "get_report_status has its figures and says whether an admin has approved it."
      : `${which} ended without a report (${report.status}). ${report.error ?? ""}`;
    app.updateModelContext({ content: [{ type: "text", text }] }).catch(() => {}); // a nicety; the card already shows it
  }, [app, report]);

  if (error) return <p className="widget error">This card couldn't connect to the chat.</p>;
  if (result?.isError) return <p className="widget error">{resultText(result) || "The report couldn't be started."}</p>;
  if (!report) {
    if (cancelled) return <p className="widget muted">The request was cancelled.</p>;
    if (stopped || (app && !canCall && result)) return <p className="widget muted">Ask the assistant how far the report has got.</p>;
    return (
      <div className="widget report" role="status">
        <p className="state">Starting the report…</p>
        <progress aria-label="Report progress" />
      </div>
    );
  }

  const working = WORKING.has(report.status);
  return (
    <div className="widget report">
      <div className="heading">
        <span className="title">Sales report</span>
        <span className="muted">
          {formatMonth(report.period_from.slice(0, 7))} to {formatMonth(report.period_to.slice(0, 7))}
        </span>
      </div>
      <State report={report} />
      {report.status === "awaiting_confirmation" && report.started_by_you && app && canCall && !stopped && <Confirm app={app} report={report} />}
      {working && (stopped || !canCall) && (
        <p className="muted small">
          {canCall ? "This card stopped checking. " : "This chat app can't update this card. Ask the assistant how far the report has got."}
          {canCall && (
            <button type="button" onClick={() => setStopped(false)}>
              Check again
            </button>
          )}
        </p>
      )}
      {report.summary && <Finished summary={report.summary} />}
    </div>
  );
}

/** One line on where the report stands, with a bar while it's being made. */
function State({ report }: { report: Report }) {
  const read = report.pages_read * PAGE_SIZE;
  const total = report.orders_to_read;
  let text: string;
  let bar = false;
  switch (report.status) {
    case "queued":
      text = "Waiting to start…";
      bar = true;
      break;
    case "awaiting_confirmation":
      text = `This report covers ${formatCount(total ?? 0)} orders, more than a year's. It runs once ${report.started_by_you ? "you confirm" : "the person who started it confirms"}.`;
      break;
    case "running":
      bar = true;
      if (report.current_step === "save report") text = "Saving the report…";
      else if (total === null) text = read === 0 ? "Reading orders…" : `Reading orders: ${formatCount(read)} so far…`;
      else text = `Reading orders: ${formatCount(Math.min(read, total))} of about ${formatCount(total)}…`;
      break;
    case "awaiting_approval":
      // The task's own result can't say whether it has been approved since.
      text = report.checked ? "Ready. Waiting for a company admin to approve it before everyone can see it." : "Ready.";
      break;
    case "published":
      text = "Ready, and published to your company.";
      break;
    default:
      return (
        <p className="state" role="status">
          {report.error ?? "This report ended without saying why."}
        </p>
      );
  }
  // A bar with no value moves without saying how far: all we know until the
  // number of orders is known. Saving is the last step, so the bar is full.
  const value = report.status !== "running" || total === null || total === 0 ? undefined : report.current_step === "save report" ? total : Math.min(read, total);
  return (
    <div role="status">
      <p className="state">{text}</p>
      {bar && <progress aria-label="Report progress" {...(value === undefined ? {} : { value, max: total ?? 1 })} />}
    </div>
  );
}

/**
 * The user's own answer about a long report, for hosts that don't show the
 * task's form. Where both appear, the first answer counts. The server checks
 * that it comes from the person who started the report.
 */
function Confirm({ app, report }: { app: NonNullable<ReturnType<typeof useToolResult>["app"]>; report: Report }) {
  const [sent, setSent] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function answer(confirm: boolean) {
    setSent(true);
    setProblem(null);
    try {
      const reply: ToolResult = await app.callServerTool({ name: "confirm_sales_report", arguments: { run_id: report.run_id, confirm } });
      if (!reply.isError) return; // the next look shows what became of it
      setProblem(resultText(reply));
    } catch {
      setProblem("The answer may not have been sent. It's safe to press again.");
    }
    setSent(false);
  }

  return (
    <div>
      <div className="answers">
        <button type="button" className="primary" disabled={sent} onClick={() => answer(true)}>
          Generate it
        </button>
        <button type="button" disabled={sent} onClick={() => answer(false)}>
          Cancel it
        </button>
        {sent && <span className="muted small">Answer sent…</span>}
      </div>
      {problem && <p className="error">{problem}</p>}
    </div>
  );
}

/** The finished report: its total, every month, and the top products and customers. */
function Finished({ summary }: { summary: Summary }) {
  const months: Bar[] = summary.by_month.map((m) => ({ label: formatMonth(m.month), detail: null, value: m.revenue, note: formatPkr(m.revenue) }));
  const ranked = (list: Ranked[]): Bar[] =>
    list.map((r) => ({ label: r.name, detail: r.detail, value: r.revenue, note: `${formatPkr(r.revenue)} · ${r.share_percent}%` }));
  return (
    <>
      <div className="total">{formatPkr(summary.total.revenue)}</div>
      <p className="muted counts">
        {formatCount(summary.total.orders)} orders · {formatCount(summary.total.units)} units
      </p>
      {summary.total.orders === 0 ? (
        <p className="muted">No orders in these months.</p>
      ) : (
        <>
          <h2>Revenue by month</h2>
          <ColumnChart title="Revenue by month" bars={months} format={formatPkrCompact} />
          <h2>Top products</h2>
          <BarChart title="Top products by revenue" bars={ranked(summary.top_products)} format={formatPkrCompact} />
          <h2>Top customers</h2>
          <BarChart title="Top customers by revenue" bars={ranked(summary.top_customers)} format={formatPkrCompact} />
        </>
      )}
    </>
  );
}

mountWidget(TaskStatus);
