// The calls a widget makes back through its host, with the standard MCP Apps
// API only. The server signs in, checks and scopes each one like any other.

import type { App } from "@modelcontextprotocol/ext-apps/react-with-deps";

export const canCallTools = (app: App | null) => Boolean(app?.getHostCapabilities()?.serverTools);
export const canAsk = (app: App | null) => Boolean(app?.getHostCapabilities()?.message);

/**
 * Puts a message in the chat as the user, for actions the model should carry
 * out (and confirm). Only ever fixed words and numbers, never a name someone
 * typed, which could hold instructions.
 */
export async function ask(app: App, text: string): Promise<void> {
  await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
}

/** Tells the model what the user did, quietly, where the host allows it. Numbers only. */
export async function tellModel(app: App, text: string): Promise<void> {
  if (!app.getHostCapabilities()?.updateModelContext) return;
  await app.updateModelContext({ content: [{ type: "text", text }] }).catch(() => {});
}

/**
 * A request_key for one action. The widget keeps it until the action's
 * details change, so pressing again after a lost reply can't do it twice.
 */
export function newRequestKey(): string {
  return `ui-${Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}
