import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { releaseNotes, SEMVER, versionMessage } from "./release-notes.ts";

// npm run release:upload:staging     (or :production)
// npm run release:upload:production -- --first
// npm run release:upload:staging -- --drill
//
// Step 18: uploads this code to an environment as a new Worker version WITHOUT
// sending it any traffic (wrangler versions upload). You then move traffic to
// it step by step with `npm run release:shift:<env>`, or put it back with
// `npm run release:rollback:<env>` (RELEASE-CHECKLIST.md).
//
// Before it uploads, it checks what makes a release traceable:
//   - package.json's version is MAJOR.MINOR.PATCH, and src/version.ts says the
//     same (test/release.test.ts checks that too);
//   - CHANGELOG.md has a dated section for it;
//   - no version on Cloudflare already carries that tag, so a tag always means
//     one build (bump the version for every release).
// The version is tagged v<version>, with the changelog's first bullet as its
// message, so `wrangler versions list` and the dashboard say what each one is.
//
// --first  The environment has never been deployed: there's nothing to roll
//          out gradually, and the Durable Object class must be created with
//          a full deploy, so it runs `wrangler deploy` instead (100% at once).
// --drill  The practice rollback (RELEASE-CHECKLIST.md section 6): uploads the
//          same code tagged v<version>-drill-<time>, skipping the tag check.

const args = process.argv.slice(2);
const [command, env] = args;
const first = args.includes("--first");
const drill = args.includes("--drill");
if (command !== "upload" || (env !== "staging" && env !== "production")) {
  console.error("Usage: node scripts/release.ts upload <staging|production> [--first | --drill]");
  process.exit(1);
}

const root = new URL("../", import.meta.url);
const wranglerBin = fileURLToPath(new URL("node_modules/wrangler/bin/wrangler.js", root));

/** Runs Wrangler with this step's own copy, the same on Windows, macOS and Linux. */
function wrangler(wranglerArgs: string[], capture = false) {
  const result = spawnSync(process.execPath, [wranglerBin, ...wranglerArgs], {
    cwd: fileURLToPath(root),
    stdio: capture ? ["inherit", "pipe", "inherit"] : "inherit",
    encoding: "utf8",
  });
  return { ok: result.status === 0, stdout: result.stdout ?? "" };
}

function fail(message: string): never {
  console.error(`\n${message}`);
  process.exit(1);
}

// 1. The version, in both places it's written.
const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as { version: string };
const version = pkg.version;
if (!SEMVER.test(version)) fail(`package.json's version "${version}" isn't MAJOR.MINOR.PATCH.`);
const inCode = /SERVER_VERSION = "([^"]+)"/.exec(readFileSync(new URL("src/version.ts", root), "utf8"))?.[1];
if (inCode !== version) fail(`src/version.ts says ${inCode ?? "nothing"}, package.json says ${version}. Make them the same.`);

// 2. Its changelog entry.
const notes = releaseNotes(readFileSync(new URL("CHANGELOG.md", root), "utf8"), version);
if (!notes) fail(`CHANGELOG.md has no "## [${version}] - <date>" section. Move what's under [Unreleased] there first.`);
if (!notes.date) fail(`CHANGELOG.md's [${version}] section has no date. Write it as "## [${version}] - YYYY-MM-DD".`);
if (notes.bullets.length === 0) fail(`CHANGELOG.md's [${version}] section lists no changes.`);

const tag = drill ? `v${version}-drill-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")}` : `v${version}`;
const message = drill ? "Rollback drill: the same code as the current version" : versionMessage(notes);

// 3. A first deploy is a full one.
if (first) {
  console.log(`First ${env} deploy of ${tag}: a full deploy (there's no earlier version to roll out from).`);
  if (!wrangler(["deploy", "--env", env]).ok) fail("The deploy failed. Nothing changed if it failed before the upload.");
  console.log(`\nDeployed. Check it: npm run release:status:${env}`);
  process.exit(0);
}

// 4. Is the environment deployed, and is the tag still free?
const status = wrangler(["deployments", "status", "--env", env, "--json"], true);
if (!status.ok) {
  fail(
    `Couldn't read ${env}'s current deployment (see the error above). If it has never been deployed, ` +
      `run npm run release:upload:${env} -- --first. Otherwise check \`npx wrangler whoami\` and your network.`,
  );
}
if (!drill) {
  const list = wrangler(["versions", "list", "--env", env, "--json"], true);
  if (list.ok) {
    try {
      const versions = JSON.parse(list.stdout) as Array<{ annotations?: Record<string, string> }>;
      if (versions.some((v) => v.annotations?.["workers/tag"] === tag)) {
        fail(`${env} already has a version tagged ${tag}. Bump the version (package.json, src/version.ts, CHANGELOG.md) for this release.`);
      }
    } catch {
      console.warn("Note: couldn't read the version list, so the tag wasn't checked for duplicates.");
    }
  }
}

// 5. Upload, with no traffic.
console.log(`Uploading ${tag} to ${env}, with no traffic: "${message}"`);
if (!wrangler(["versions", "upload", "--env", env, "--tag", tag, "--message", message]).ok) {
  fail(
    "The upload failed. If Wrangler says a Durable Object class change (exports) is pending, this release can't be rolled out " +
      "gradually: deploy it on its own with npm run deploy:" + env + " (RELEASE-CHECKLIST.md, section 1).",
  );
}
console.log(
  [
    "",
    `Uploaded ${tag}. It gets no traffic until you move some to it. Next (RELEASE-CHECKLIST.md, section 3):`,
    `  npm run release:status:${env}                       the current version: your rollback target`,
    `  npm run release:shift:${env} -- <new>@10% <old>@90%  start the rollout`,
    `  npm run release:rollback:${env} -- <old>            put the old version back`,
  ].join("\n"),
);
