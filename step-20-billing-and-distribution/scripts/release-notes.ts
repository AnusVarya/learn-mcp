// Reading CHANGELOG.md for a release (step 18). Pure functions only, so the
// tests can check them without Wrangler or a network: scripts/release.ts
// uses them before it uploads a version, and test/release.test.ts checks that
// the version you're about to ship has an entry.

/** A release's version: MAJOR.MINOR.PATCH, as in package.json. */
export const SEMVER = /^\d+\.\d+\.\d+$/;

export type ReleaseNotes = { version: string; date: string | null; bullets: string[] };

/**
 * The section `## [<version>] - <date>` of a Keep a Changelog file, with every
 * bullet under it (from all its ### groups). Null when there's no such section.
 * Line endings don't matter (Git on Windows may write CRLF).
 */
export function releaseNotes(changelog: string, version: string): ReleaseNotes | null {
  const lines = changelog.replaceAll("\r\n", "\n").split("\n");
  const escaped = version.replaceAll(".", "\\.");
  const heading = new RegExp(`^## \\[${escaped}\\](?:\\s*-\\s*(\\d{4}-\\d{2}-\\d{2}))?\\s*$`);
  const start = lines.findIndex((line) => heading.test(line));
  if (start === -1) return null;
  const date = heading.exec(lines[start] ?? "")?.[1] ?? null;
  const bullets: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("## ")) break;
    const bullet = /^\s*[-*]\s+(.*\S)\s*$/.exec(line);
    if (bullet?.[1]) bullets.push(bullet[1]);
  }
  return { version, date, bullets };
}

/**
 * The version's message on Cloudflare: its first changelog bullet, without
 * Markdown, cut to 100 characters (Cloudflare keeps messages short).
 */
export function versionMessage(notes: ReleaseNotes): string {
  const first = (notes.bullets[0] ?? `Release ${notes.version}`).replace(/[`*]/g, "");
  return first.length <= 100 ? first : `${first.slice(0, 99)}…`;
}
