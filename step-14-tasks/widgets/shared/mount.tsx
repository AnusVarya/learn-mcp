import { type ComponentType, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";

/** Renders a widget into the page's #root (scripts/build-widgets.ts writes the page). */
export function mountWidget(Widget: ComponentType): void {
  const root = document.getElementById("root");
  if (!root) throw new Error("The widget page has no #root element.");
  createRoot(root).render(
    <StrictMode>
      <Widget />
    </StrictMode>,
  );
}
