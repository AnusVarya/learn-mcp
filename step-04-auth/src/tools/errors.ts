// Tool errors are results with isError: true, not exceptions. The model reads
// the text and decides what to do next, so every message says what went wrong
// and how to recover (book lesson 17.3).

export function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

/** For get_note and delete_note when no note has the ID. */
export function noteNotFound(id: string) {
  return toolError(
    `No note has the ID '${id}'. It may have been deleted, or the ID may be mistyped. ` +
      "Call list_notes to see the notes that exist and their IDs.",
  );
}

/**
 * For failures the caller didn't cause, such as KV being unavailable or a
 * stored note that can't be read. The real error goes to Workers Logs for you;
 * the model gets a message without internal details, plus `nextStep`, which
 * says what is safe to do next for this particular tool.
 */
export function storeFailed(tool: string, error: unknown, nextStep: string) {
  console.error(`${tool} failed`, error);
  return toolError(`The notes store couldn't complete this request. ${nextStep}`);
}
