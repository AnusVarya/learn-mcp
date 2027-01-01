// What the purchase-order card does with its tool's result: plain functions, so tests can import them.

export type Order = {
  po_number: number;
  supplier: string;
  status: "draft" | "approved" | "sent" | "partly_received" | "received" | "cancelled";
  expected_date: string;
  overdue: boolean;
  total: number;
  currency: string | null;
  notes: string | null;
  cancel_reason: string | null;
  self_approved: boolean;
  lines: { sku: string; name: string; quantity: number; received: number; unit_cost: number }[];
  reminders?: { kind: "approval" | "delivery"; level: "reminder" | "escalation"; raised_at: string }[];
  viewer_can_manage?: boolean;
};

export function asOrder(value: unknown): Order | null {
  const v = value as Partial<Order> | null;
  return v && typeof v.po_number === "number" && Array.isArray(v.lines) ? (v as Order) : null;
}

export const STEPS = ["Draft", "Approved", "Sent", "Received"] as const;

/** How many of STEPS are done. A cancelled order has none to show. */
export function stepsDone(status: Order["status"]): number {
  return { draft: 1, approved: 2, sent: 3, partly_received: 3, received: 4, cancelled: 0 }[status];
}

export const STATUS_WORDS: Record<Order["status"], string> = {
  draft: "Waiting for approval",
  approved: "Approved, not sent",
  sent: "Sent to supplier",
  partly_received: "Partly received",
  received: "Received",
  cancelled: "Cancelled",
};

/** One line for the reminders still open, or null. */
export function reminderNote(order: Order): string | null {
  const open = order.reminders ?? [];
  if (open.some((r) => r.level === "escalation")) return "Escalated: still waiting after two reminders' time.";
  if (open.some((r) => r.kind === "approval")) return "Reminder: still waiting for approval.";
  return open.length > 0 ? "Reminder: the delivery is past its expected date." : null;
}

export const canReceive = (order: Order) => ["approved", "sent", "partly_received"].includes(order.status);

/** The next step that is a manager's, as fixed words and the number: it is confirmed in the chat. */
export function managerStep(order: Order): { label: string; message: string } | null {
  if (!order.viewer_can_manage) return null;
  if (order.status === "draft") return { label: "Approve…", message: `Approve purchase order ${order.po_number}.` };
  if (order.status === "approved") return { label: "Mark as sent…", message: `Mark purchase order ${order.po_number} as sent.` };
  return null;
}
