// Tool errors are results with isError: true, not exceptions. The model reads
// the text and decides what to do next, so every message says what went wrong
// and how to recover (book lesson 17.3).

export function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

/**
 * For failures the caller didn't cause, such as Neon being unreachable or a
 * query timing out. The real error (which may name tables, columns or hosts)
 * goes to Workers Logs for you; the model gets a message without internal
 * details, plus `nextStep`, which says what is safe to do next for this tool.
 */
export function databaseFailed(tool: string, error: unknown, nextStep: string) {
  console.error(`${tool} failed`, error);
  return toolError(`The sales database couldn't complete this request. ${nextStep}`);
}
