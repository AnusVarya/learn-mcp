import { describe, expect, it } from "vitest";
import changelog from "../CHANGELOG.md?raw";
import packageJson from "../package.json?raw";
import { releaseNotes, SEMVER, versionMessage } from "../scripts/release-notes";
import { SERVER_VERSION } from "../src/version";

// Step 18: what makes a release traceable. The version is the same in
// package.json and in the server info clients see, and CHANGELOG.md says what
// that version changed (scripts/release.ts refuses to upload without it).

const pkg = JSON.parse(packageJson) as { version: string };

describe("the release version", () => {
  it("is MAJOR.MINOR.PATCH, and the same in package.json and src/version.ts", () => {
    expect(pkg.version).toMatch(SEMVER);
    expect(SERVER_VERSION).toBe(pkg.version);
  });

  it("has a dated CHANGELOG.md section that lists its changes", () => {
    const notes = releaseNotes(changelog, pkg.version);
    expect(notes, `CHANGELOG.md needs "## [${pkg.version}] - YYYY-MM-DD"`).not.toBeNull();
    expect(notes?.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(notes?.bullets.length).toBeGreaterThan(0);
  });

  it("is the newest dated section, so the changelog and the release can't drift apart", () => {
    const newest = /^## \[(\d+\.\d+\.\d+)\]/m.exec(changelog.replaceAll("\r\n", "\n"))?.[1];
    expect(newest).toBe(pkg.version);
  });
});

describe("reading the changelog (scripts/release-notes.ts)", () => {
  const sample = [
    "# Changelog",
    "## [Unreleased]",
    "- Not yet",
    "## [1.2.0] - 2027-01-05",
    "### Added",
    "- `find_products` takes an optional `limit`",
    "### Fixed",
    "* A slow query",
    "## [1.1.0] - 2026-12-30",
    "- Older",
  ].join("\r\n");

  it("finds one version's bullets from all its groups, and stops at the next version", () => {
    expect(releaseNotes(sample, "1.2.0")).toEqual({
      version: "1.2.0",
      date: "2027-01-05",
      bullets: ["`find_products` takes an optional `limit`", "A slow query"],
    });
    expect(releaseNotes(sample, "1.3.0")).toBeNull();
    expect(releaseNotes(sample, "1.2")).toBeNull();
  });

  it("makes a short, plain version message from the first bullet", () => {
    const notes = releaseNotes(sample, "1.2.0");
    expect(notes && versionMessage(notes)).toBe("find_products takes an optional limit");
    expect(versionMessage({ version: "9.9.9", date: null, bullets: ["x".repeat(150)] })).toHaveLength(100);
  });
});
