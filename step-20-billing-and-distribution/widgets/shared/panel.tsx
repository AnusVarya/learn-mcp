// What every component in this library shares: the same props for its title
// and state, and one way of showing "nothing here" and "that failed".
//
//   title    what the component shows. Always its accessible name; drawn above
//            it only with showTitle.
//   data     what to draw, already formatted or with its formatter. A
//            component never calls a tool or reads the tool result itself.
//   state    "ready" (default), "empty" or "error".
//   message  the line shown instead of the data when state isn't "ready".

import type { ReactNode } from "react";
import "./components.css";

export type PanelState = "ready" | "empty" | "error";

export type PanelProps = {
  title: string;
  showTitle?: boolean;
  state?: PanelState;
  message?: string;
};

/** A whole widget that has only a line to say: loading, cancelled or failed. */
export function Notice({ tone = "muted", children }: { tone?: "muted" | "error"; children: ReactNode }) {
  return <p className={`widget ${tone}`}>{children}</p>;
}

export function Panel({ title, showTitle = false, state = "ready", message, children }: PanelProps & { children: ReactNode }) {
  return (
    <section className="panel" aria-label={title}>
      {showTitle && <h2 className="panel-title">{title}</h2>}
      {state === "ready" ? children : <p className={state === "error" ? "error" : "muted"}>{message}</p>}
    </section>
  );
}
