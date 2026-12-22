# Changelog

Every release of the Stockroom sales server (`learn-mcp-step-18`), newest first, in the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format. The version follows [Semantic Versioning](https://semver.org/), read for an MCP server (RELEASE-CHECKLIST.md, section 1):

- **MAJOR:** something a client or a saved chat relies on stops working. For example, a tool, argument or widget is removed or renamed, an argument becomes required, or a result changes shape.
- **MINOR:** something new that nothing has to change for, such as a tool, an optional argument, a widget or a setting.
- **PATCH:** a fix that keeps every tool's name, schema and result shape.

Before a release, move what's under **[Unreleased]** into a new dated section, bump the version in `package.json` and `src/version.ts`, and keep each section's first bullet short. It becomes the version's message on Cloudflare. `npm run release:upload:<env>` refuses a version with no dated section here.

## [Unreleased]

## [1.0.0] - 2026-12-21

First production release: step 17's server, run as three environments with a gated pipeline.

### Added

- First production release, with staging, a gated CI pipeline and gradual rollouts.
- Separate dev, staging and production environments, each with its own D1, Neon branch, Hyperdrive configs, KV, queues, Workflow, Durable Object storage, rate limits and secrets (`wrangler.jsonc`).
- CI/CD (`.github/workflows/step-18.yml`): tests on every push, staging on `main`, the evals against staging with a release gate (`evals/ci-baseline.json`), then production after a manual approval.
- Gradual releases: CI uploads a version to production with no traffic, and you move traffic to it step by step (`npm run release:*`, RELEASE-CHECKLIST.md).
- The server's version in its MCP server info (`src/version.ts`), so each client shows which release it's talking to.
- The cross-client test plan (CROSS-CLIENT-TEST-PLAN.md) and the release checklist (RELEASE-CHECKLIST.md).

### Fixed

- The queue consumers and the Workflow's spans named their queues and Workflow after production only, so another environment's imports and events would never have been handled. The names now come from each environment's `RESOURCE_PREFIX`.

### Migrations

- None. The Neon schema (migrations 0001 to 0018) and the D1 auth schema are unchanged from step 17.
