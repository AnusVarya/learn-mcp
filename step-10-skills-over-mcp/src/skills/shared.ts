import { type Skill, skillEntry } from "@modelcontextprotocol/server/ext/skills";
import { SKILL_FILES } from "./generated/files";
import { COMPANY_PLAYBOOK, SKILL_PREFIX, skillPath } from "./uris";

// The shared skills: the same files for every company, bundled from skills/
// by scripts/build-skills.ts. They hold no company's data, only steps that
// call this server's tools, and every one of those tools is scoped to the
// caller's company. So it's safe for everyone to see them, and the only
// per-company skill is company-playbook (src/skills/company-playbook.ts).

type SharedName = keyof typeof SKILL_FILES;
const SHARED_NAMES = Object.keys(SKILL_FILES) as SharedName[];
if ((SHARED_NAMES as string[]).includes(COMPANY_PLAYBOOK)) {
  throw new Error(`skills/${COMPANY_PLAYBOOK} would clash with the per-company skill of that name.`);
}

// The entries (digests, sizes, frontmatter) are worked out the first time a
// request asks, then kept for the life of this copy of the Worker. That keeps
// nothing from a request: they come from files bundled into the code, the
// same for everyone. Only the finished array is kept, never a promise, so no
// request ever waits on work another request started.
let entries: Skill[] | undefined;

/** The shared skills' entries, as skills/list and skills/get carry them. */
export async function sharedSkillEntries(): Promise<Skill[]> {
  entries ??= await Promise.all(SHARED_NAMES.map((name) => skillEntry(skillPath(name), SKILL_FILES[name])));
  return entries;
}

/** One shared skill file's text by URI, or undefined if no shared skill has that file. */
export function sharedSkillFile(uri: string): { name: string; file: string; text: string } | undefined {
  const base = `skill://${SKILL_PREFIX}/`;
  if (!uri.startsWith(base)) return undefined;
  const rest = uri.slice(base.length);
  const slash = rest.indexOf("/");
  if (slash < 0) return undefined;
  const name = rest.slice(0, slash);
  const file = rest.slice(slash + 1);
  if (!(SHARED_NAMES as string[]).includes(name)) return undefined;
  const files: Record<string, string> = SKILL_FILES[name as SharedName];
  // Own properties only, so a path like "constructor" can't reach the prototype.
  return Object.hasOwn(files, file) ? { name, file, text: files[file]! } : undefined;
}
