// Splitting a policy document into passages: one per numbered rule (book
// lesson 19.13), so every answer cites exactly one rule, by its line.
//
// The format is plain Markdown, the way a sales manager would write it:
//
//   # Discounts                      <- line 1: the title (required)
//                                    <- other lines before the rules are kept
//   1. A sales rep may give ...      <- line 3: a rule, cited as line 3
//   2. A discount above 10% ...      <- line 4
//      and up to 15% needs ...       <- a continuation: part of rule 2
//
// `line` counts every line of the text, title and blank lines included, so it
// is the line a person sees when they open the file.
//
// No imports: the Worker (add_policy_document) and scripts/embed.ts share it.

/** The most a single document may hold, so one call can't embed a book. */
export const MAX_DOCUMENT_CHARACTERS = 20_000;
export const MAX_RULES_PER_DOCUMENT = 60;
/** Matches the CHECK on policy_passages.content (migration 0011). */
export const MAX_RULE_CHARACTERS = 2_000;

export type Passage = {
  /** The line the rule starts on, counting from 1. */
  line: number;
  /** The rule's own number, as written ("2." gives 2). */
  rule: number;
  /** The rule's text, without its number, continuation lines joined. */
  content: string;
};

export type PolicyDocument = { title: string; passages: Passage[] };

/** A document that can't be split; the message says what to fix. */
export class PolicyTextError extends Error {}

const TITLE = /^#\s+(\S.*)$/;
const RULE = /^\s*(\d{1,3})\.\s+(\S.*)$/;

export function splitIntoPassages(text: string): PolicyDocument {
  if (text.length > MAX_DOCUMENT_CHARACTERS) {
    throw new PolicyTextError(
      `The document is ${text.length.toLocaleString("en")} characters; the limit is ` +
        `${MAX_DOCUMENT_CHARACTERS.toLocaleString("en")}. Split it into smaller documents.`,
    );
  }
  const lines = text.replace(/\r\n?/g, "\n").split("\n");

  const firstLine = (lines.find((l) => l.trim() !== "") ?? "").trim();
  const title = TITLE.exec(firstLine)?.[1]?.trim();
  if (!title) {
    throw new PolicyTextError('The document must start with a title line such as "# Discounts".');
  }

  const passages: Passage[] = [];
  let current: Passage | undefined;
  lines.forEach((raw, index) => {
    const line = raw.trim();
    const rule = RULE.exec(raw);
    if (rule) {
      current = { line: index + 1, rule: Number(rule[1]), content: (rule[2] ?? "").trim() };
      passages.push(current);
    } else if (line === "" || TITLE.test(line)) {
      current = undefined; // a blank line or a heading ends a rule
    } else if (current) {
      current.content = `${current.content} ${line}`; // a continuation line
    }
    // Any other line before the first rule (an owner line, a note) is kept in
    // the file and counted for line numbers, but isn't a passage.
  });

  if (passages.length === 0) {
    // Two ways a document loses its line breaks on the way in, named so the
    // caller can fix them: escaped as the two characters \ and n, or gone
    // (a single-line text box), leaving the rules mid-line.
    const hint = text.includes("\\n")
      ? " The line breaks arrived as the two characters \\n instead of real new lines: send the text with real line breaks."
      : lines.filter((l) => l.trim() !== "").length === 1 && /\s\d{1,3}\.\s/.test(text)
        ? " The whole document arrived as one line: each rule must start on a new line."
        : "";
    throw new PolicyTextError(`The document has no numbered rules. Write each rule on its own line, like "1. ...".${hint}`);
  }
  if (passages.length > MAX_RULES_PER_DOCUMENT) {
    throw new PolicyTextError(
      `The document has ${passages.length} rules; the limit is ${MAX_RULES_PER_DOCUMENT}. Split it into smaller documents.`,
    );
  }
  const tooLong = passages.find((p) => p.content.length > MAX_RULE_CHARACTERS);
  if (tooLong) {
    throw new PolicyTextError(
      `Rule ${tooLong.rule} (line ${tooLong.line}) is ${tooLong.content.length} characters; ` +
        `the limit is ${MAX_RULE_CHARACTERS}. Split it into shorter rules.`,
    );
  }
  return { title, passages };
}
