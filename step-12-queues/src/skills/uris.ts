// Where the server's skills live: skill://stockroom/<name>/<file>. "stockroom"
// is only a prefix that groups them (the Skills extension lets a server pick
// one); the last segment before the file is the skill's name, as the
// extension requires. No company or user ID ever appears in a skill URI: the
// company-playbook skill has the same URI for everyone, and the server picks
// whose playbook it is from the verified tenant context.

export const SKILL_PREFIX = "stockroom";

/** The skill built for each company from its own playbook (src/skills/company-playbook.ts). */
export const COMPANY_PLAYBOOK = "company-playbook";

/** The URI of one of a skill's files; its SKILL.md by default. */
export function skillUri(name: string, file = "SKILL.md"): string {
  return `skill://${SKILL_PREFIX}/${name}/${file}`;
}

/** The skill path skillEntry() takes: the prefix and the name. */
export function skillPath(name: string): string {
  return `${SKILL_PREFIX}/${name}`;
}

/** The MIME type a skill file is served with, from its extension. */
export function mimeTypeOf(file: string): string {
  if (file.endsWith(".md")) return "text/markdown";
  if (file.endsWith(".json")) return "application/json";
  if (file.endsWith(".csv")) return "text/csv";
  return "text/plain";
}
