// The server's release version (step 18). Clients see it in the server info
// they get when they connect, so a person testing a release can tell which one
// they're talking to. Keep it the same as package.json's "version" and the
// newest dated section of CHANGELOG.md: test/release.test.ts and
// scripts/release.ts both refuse a release where they differ.
export const SERVER_VERSION = "1.0.0";
