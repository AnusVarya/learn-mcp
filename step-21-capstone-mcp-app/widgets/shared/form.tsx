// Input the user fills in and sends. A widget's own buttons that only change
// what is shown (a filter, "Load more") don't need one.

import type { FormEvent, ReactNode } from "react";
import { Panel, type PanelProps } from "./panel";

export type FormData = {
  submitLabel: string;
  canSubmit: boolean;
  /** What went wrong with the last attempt. */
  error?: string | null;
  /** Why the form can't be used here at all. */
  notice?: string | null;
  /** What is still missing, under the button. */
  hint?: string | null;
};

export function Form({
  data,
  onSubmit,
  children,
  ...panel
}: PanelProps & { data: FormData; onSubmit: (event: FormEvent) => void; children: ReactNode }) {
  return (
    <Panel {...panel}>
      {/* A pressed button, not a form submission: a host's sandbox may block those. */}
      <form className="form" onSubmit={(event) => event.preventDefault()}>
        {children}
        {data.error && <p className="error">{data.error}</p>}
        {data.notice && <p className="muted small">{data.notice}</p>}
        <button type="button" className="primary" disabled={!data.canSubmit} onClick={onSubmit}>
          {data.submitLabel}
        </button>
        {data.hint && <p className="muted small">{data.hint}</p>}
      </form>
    </Panel>
  );
}

/** A labelled input. */
export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  );
}
