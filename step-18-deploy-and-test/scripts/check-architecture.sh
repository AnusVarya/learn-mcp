#!/usr/bin/env bash
# scripts/check-architecture.sh: checks the rules in ARCHITECTURE.md by
# searching the source (npm run check:architecture; CI runs it on every push).
#
# Each rule is a search: the thing a rule controls (importing "pg", writing
# an "org:" key, reading a secret...) may appear only in the files the rule
# allows. Anything found anywhere else fails the check, printing the rule,
# the file and the line. The check also fails, rather than passes, when it
# can't do its job:
#   - a folder or file a rule depends on is missing (renamed or moved);
#   - grep itself fails (exit status 2: a bad pattern or an unreadable file);
#   - a rule's pattern doesn't match its own example line (a broken regex);
#   - a rule's search finds nothing in the file that is supposed to do the
#     thing (so the pattern no longer matches how the code is written, and
#     would miss a violation too).
#
# What a search can't catch (other tests and code review must):
#   - Code that reaches a thing indirectly: `const { CONFIG } = env`,
#     `env["CONFIG"]`, a re-export through an allowed file, a dynamic import
#     with a computed path, or a dependency that uses "pg" for us.
#   - Strings built in pieces ("org" + ":", "BEG" + "IN"), or SQL loaded from
#     a file.
#   - Whether the code does the right thing at run time: that forTenant is
#     called with the verified tenant, that row-level security holds, that a
#     key built by the helpers is the right one. The tests prove those
#     (test/tenancy/, test/data-matrix.test.ts, test/tenant-keys.test.ts).
#   - Lines inside a /* ... */ comment that don't start with * (comment lines
#     starting with // or * are skipped, so prose may name these things).
#   - scripts/ and test/: they run on your computer, not in the Worker, and
#     may use the owner's connection on purpose (migrations, test setup).
#
# Needs bash and GNU grep (Linux, GitHub Actions, or Git Bash on Windows).

set -uo pipefail
cd "$(dirname "$0")/.." || exit 2

failed=0
rules=0

fail() {
  echo "FAIL  $*"
  failed=1
}

# Every folder and file a rule names must exist, or the rule checks nothing.
for path in src src/tools src/db src/tenant src/company src/state src/auth src/confirm widgets \
  src/db/client.ts src/tenant/keys.ts src/company/settings.ts src/state/user-state-stub.ts \
  src/auth/auth.ts src/confirm/confirm.ts src/server.ts ARCHITECTURE.md; do
  [ -e "$path" ] || fail "setup: $path is missing. A rule depends on it: update ARCHITECTURE.md and this script together."
done
if [ "$failed" -ne 0 ]; then
  echo "Architecture check could not run."
  exit 1
fi

# check RULE DESCRIPTION ALLOWED EXPECT_IN PATTERN EXAMPLE PATH...
#   ALLOWED    an extended regex for the files allowed to match (^$ for none)
#   EXPECT_IN  a file that must match at least once ("" for none)
#   EXAMPLE    a line the pattern must match (a test of the pattern itself)
check() {
  local rule="$1" description="$2" allowed="$3" expect_in="$4" pattern="$5" example="$6"
  shift 6
  rules=$((rules + 1))

  printf '%s\n' "$example" | grep -qE -- "$pattern"
  local selftest=$?
  if [ "$selftest" -eq 1 ]; then
    fail "$rule: its pattern doesn't match its own example, so it can't find anything: $example"
    return
  elif [ "$selftest" -ne 0 ]; then
    fail "$rule: grep couldn't use its pattern (exit $selftest)"
    return
  fi

  local output status
  output=$(grep -rnE --include='*.ts' --include='*.tsx' --exclude-dir=generated --exclude-dir=node_modules -- "$pattern" "$@")
  status=$?
  if [ "$status" -gt 1 ]; then
    fail "$rule: the search failed (grep exit $status)"
    return
  fi

  local found_expected=0 line file
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    file="${line%%:*}"
    # Comment lines may name the thing a rule is about.
    if printf '%s\n' "$line" | grep -qE '^[^:]+:[0-9]+:[[:space:]]*(//|\*|/\*)'; then continue; fi
    if [ -n "$expect_in" ] && [ "$file" = "$expect_in" ]; then found_expected=1; fi
    if ! printf '%s\n' "$file" | grep -qE -- "$allowed"; then
      fail "$rule ($description): ${line}"
    fi
  done <<<"$output"

  if [ -n "$expect_in" ] && [ "$found_expected" -eq 0 ]; then
    fail "$rule: found nothing in $expect_in, which should match. The pattern no longer fits the code, so it would miss a violation too."
  fi
}

# Rule 1. Only src/db/client.ts talks to Postgres directly.
check "Rule 1a" 'only src/db/client.ts imports the database driver' \
  '^src/db/client\.ts$' 'src/db/client.ts' \
  '(from|import)[[:space:]]*\(?[[:space:]]*["'"'"']pg(/[^"'"'"']*)?["'"'"']|require\([[:space:]]*["'"'"']pg["'"'"']' \
  'import { Client } from "pg";' \
  src widgets

check "Rule 1b" 'only src/db/client.ts begins, commits or rolls back a transaction' \
  '^src/db/client\.ts$' 'src/db/client.ts' \
  '["'"'"'`][[:space:]]*(BEGIN|COMMIT|ROLLBACK|START TRANSACTION)([[:space:];"'"'"'`]|$)' \
  'await client.query("BEGIN READ ONLY");' \
  src

check "Rule 1c" 'only src/db/client.ts sets the tenant with set_config' \
  '^src/db/client\.ts$' 'src/db/client.ts' \
  'set_config' \
  "SELECT set_config('app.tenant_id', \$1, true)" \
  src

# Rule 2. Keys and names that carry the company are built in one place.
check "Rule 2a" 'only src/tenant/keys.ts writes an "org:" key or name' \
  '^src/tenant/keys\.ts$' 'src/tenant/keys.ts' \
  '["'"'"'`]org:' \
  'return `org:${orgId}:user:${userId}`;' \
  src widgets

check "Rule 2b" 'only src/company/settings.ts uses Workers KV (env.CONFIG)' \
  '^src/company/settings\.ts$' 'src/company/settings.ts' \
  'env\.CONFIG([^A-Za-z0-9_]|$)' \
  'await env.CONFIG.get(key, "json");' \
  src

check "Rule 2c" 'only src/state/user-state-stub.ts gets a UserState Durable Object' \
  '^src/state/user-state-stub\.ts$' 'src/state/user-state-stub.ts' \
  'USER_STATE\.(getByName|idFromName|idFromString|newUniqueId|get)[[:space:]]*\(' \
  'return env.USER_STATE.getByName(tenantObjectName(tenant));' \
  src

# Rule 3. Each secret is read in one place.
check "Rule 3a" 'only src/auth/ reads BETTER_AUTH_SECRET' \
  '^src/auth/' 'src/auth/auth.ts' \
  'BETTER_AUTH_SECRET' \
  'secret: env.BETTER_AUTH_SECRET,' \
  src widgets

check "Rule 3b" 'only src/confirm/confirm.ts reads CONFIRMATION_KEY' \
  '^src/confirm/confirm\.ts$' 'src/confirm/confirm.ts' \
  'CONFIRMATION_KEY' \
  'key: confirmationKey(env.CONFIRMATION_KEY),' \
  src widgets

check "Rule 3c" 'only src/db/client.ts reads a Hyperdrive connection string' \
  '^src/db/client\.ts$' 'src/db/client.ts' \
  '\.connectionString([^A-Za-z0-9_]|$)' \
  'return env.HYPERDRIVE.connectionString;' \
  src

# Rule 4. Nothing outside src/tools/ imports from it, except src/server.ts, which registers the tools.
check "Rule 4" 'only src/tools/ and src/server.ts import from src/tools/' \
  '^src/(tools/|server\.ts$)' 'src/server.ts' \
  '(from|import)[[:space:]]*\(?[[:space:]]*["'"'"'](\./|(\.\./)+)tools/' \
  'import { untrusted } from "../tools/untrusted";' \
  src

# Rule 5. No tool input schema has a company or user field: they come only from the verified token.
check "Rule 5" 'no tool schema has a company or user ID field' \
  '^$' '' \
  '["'"'"']?(org_id|orgId|organizationId|tenant_id|tenantId|user_id|userId)["'"'"']?[[:space:]]*:[[:space:]]*z([^A-Za-z0-9_]|$)' \
  '  orgId: z.string().describe("The company"),' \
  src/tools

if [ "$failed" -ne 0 ]; then
  echo "Architecture check FAILED. Fix the code, or change the rule in ARCHITECTURE.md and here in a separate change."
  exit 1
fi
echo "Architecture check passed: $rules rules, no violations."
