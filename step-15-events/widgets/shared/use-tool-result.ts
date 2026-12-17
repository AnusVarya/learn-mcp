// The "-with-deps" build of the React helpers already has its own dependencies
// (the MCP client and zod) bundled and minified by the package, which makes
// each widget page about 60 KB smaller than bundling them ourselves.
import { type App, useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react-with-deps";
import { useState } from "react";

/** What the host sends a widget when its tool returns: the tool's CallToolResult. */
export type ToolResult = Parameters<NonNullable<App["ontoolresult"]>>[0];

/**
 * Connects a widget to its host with the standard MCP Apps API only, and
 * returns the result of the tool that opened it.
 *
 * - The handlers are set in onAppCreated, before the connection opens, so the
 *   first tool result can't arrive before anything is listening.
 * - useHostStyles applies the host's theme (its CSS variables and fonts), so
 *   the widget follows light and dark mode in Claude and ChatGPT alike.
 * - autoResize keeps the iframe as tall as what the widget renders.
 *
 * Read result.structuredContent, the tool's typed output, rather than parsing
 * its text, which is written for the model.
 */
export function useToolResult(name: string) {
  const [result, setResult] = useState<ToolResult | null>(null);
  // The arguments the model called the tool with, so a widget can repeat the
  // call (for example with a cursor for the next page) with the same filters.
  const [input, setInput] = useState<Record<string, unknown>>({});
  const [cancelled, setCancelled] = useState(false);
  const { app, isConnected, error } = useApp({
    appInfo: { name, version: "0.1.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (created) => {
      created.ontoolinput = (params) => setInput(params.arguments ?? {});
      created.ontoolresult = (params) => setResult(params);
      created.ontoolcancelled = () => setCancelled(true);
    },
  });
  useHostStyles(app);
  return { app, isConnected, error, result, input, cancelled };
}

/** The text of a tool result, for showing a tool's error message as it wrote it. */
export function resultText(result: ToolResult): string {
  return result.content
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("\n")
    .trim();
}
