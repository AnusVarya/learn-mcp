import { logSafely } from "../db/safe-error";

// Tool errors are results with isError: true, not exceptions. The model reads
// the text and decides what to do next, so every message says what went wrong
// and how to recover (book lesson 17.3).

export function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

/**
 * For failures the caller didn't cause, such as Neon being unreachable or a
 * query timing out. The error's kind and place (code, table, constraint, but
 * never its message or detail, which can hold row values) go to Workers Logs
 * for you; the model gets a message without internal details or data, plus
 * `nextStep`, which says what is safe to do next for this tool.
 */
export function databaseFailed(tool: string, error: unknown, nextStep: string) {
  logSafely(`${tool} failed`, error);
  return toolError(`The sales database couldn't complete this request. ${nextStep}`);
}

/**
 * The refusal every admin-only tool gives a member. The role was read from
 * the membership table on this request (src/tenant/context.ts), so it's
 * current: retrying won't help until an admin changes it.
 */
export function adminOnly(action: string) {
  return toolError(
    `Forbidden (403): only admins of this company can ${action}, and this user is a member. ` +
      "Tell the user to ask one of their company's admins. Don't retry: the answer won't change " +
      "unless an admin changes their role.",
  );
}
