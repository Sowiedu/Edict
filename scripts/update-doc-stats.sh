#!/usr/bin/env bash
# update-doc-stats.sh — Keep hardcoded stats in markdown docs current.
# Called by .githooks/pre-commit. Uses content-based sed patterns (not line
# numbers) so it's resilient to doc restructuring.
#
# Speed: uses `vitest list --json` (~0.6s, no test execution) when test files
# are staged, and skips entirely when no test or example files are staged.
# Pass --force to always recount, and --exact to run vitest for expanded
# runtime counts (including dynamic it.each loops).
#
# Dependencies: node/npx (vitest)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

FORCE=false
EXACT=false
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=true ;;
    --exact) EXACT=true ;;
  esac
done

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

# Cross-platform in-place sed (macOS uses -i '', GNU uses -i)
sedi() {
  if sed --version 2>/dev/null | grep -q 'GNU'; then
    sed -i "$@"
  else
    sed -i '' "$@"
  fi
}

# ---------------------------------------------------------------------------
# 1. Detect what changed (skip expensive steps when possible)
# ---------------------------------------------------------------------------

TESTS_CHANGED=false
EXAMPLES_CHANGED=false

if [ "$FORCE" = true ]; then
  TESTS_CHANGED=true
  EXAMPLES_CHANGED=true
elif git rev-parse --is-inside-work-tree &>/dev/null; then
  # Check staged files for relevant changes
  STAGED=$(git diff --cached --name-only 2>/dev/null || true)
  echo "$STAGED" | grep -qE '\.test\.ts$' && TESTS_CHANGED=true
  echo "$STAGED" | grep -qE '^examples/[^/]+\.edict\.json$' && EXAMPLES_CHANGED=true
else
  # Not in a git repo (manual run) — recount everything
  TESTS_CHANGED=true
  EXAMPLES_CHANGED=true
fi

# ---------------------------------------------------------------------------
# 2. Gather actual counts (only when relevant files changed)
# ---------------------------------------------------------------------------

TEST_COUNT=""
FILE_COUNT=""
EXAMPLE_COUNT=""

if [ "$EXAMPLES_CHANGED" = true ]; then
  EXAMPLE_COUNT=$(find examples -maxdepth 1 -name '*.edict.json' -type f | wc -l | tr -d ' ')
fi

if [ "$TESTS_CHANGED" = true ]; then
  TMPFILE=$(mktemp)
  trap 'rm -f "$TMPFILE"' EXIT

  if [ "$EXACT" = true ]; then
    # Full run (expands dynamic it.each loops) - only when --exact is requested
    if ! npx vitest run --reporter=json --outputFile="$TMPFILE" >/dev/null 2>&1; then
      echo "WARNING: vitest run failed - skipping test count update" >&2
    else
      COUNTS=$(node -e '
const fs = require("node:fs");
const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const tests = d.numTotalTests || 0;
const files = Array.isArray(d.testResults) ? d.testResults.length : 0;
if (tests < 1 || files < 1) process.exit(1);
console.log(tests + " " + files);
' "$TMPFILE" 2>/dev/null) || { echo "WARNING: could not parse test count from vitest JSON" >&2; COUNTS=""; }
      if [ -n "$COUNTS" ]; then
        TEST_COUNT="${COUNTS%% *}"
        FILE_COUNT="${COUNTS##* }"
      fi
    fi
  else
    # Fast static collection (~0.6s) - never executes the test suite on pre-commit
    if ! npx vitest list --json="$TMPFILE" >/dev/null 2>&1; then
      echo "WARNING: vitest list failed - skipping test count update" >&2
    else
      COUNTS=$(node -e '
const fs = require("node:fs");
const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (!Array.isArray(d) || d.length < 1) process.exit(1);
const files = new Set(d.map(x => x.file));
console.log(d.length + " " + files.size);
' "$TMPFILE" 2>/dev/null) || { echo "WARNING: could not parse test count from vitest list JSON" >&2; COUNTS=""; }
      if [ -n "$COUNTS" ]; then
        TEST_COUNT="${COUNTS%% *}"
        FILE_COUNT="${COUNTS##* }"
      fi
    fi
  fi
fi

# Nothing changed — exit early
if [ -z "$TEST_COUNT" ] && [ -z "$FILE_COUNT" ] && [ -z "$EXAMPLE_COUNT" ]; then
  echo "Doc stats: no test/example changes staged, skipping update."
  exit 0
fi

echo "Stats: ${TEST_COUNT:-unchanged} tests across ${FILE_COUNT:-unchanged} files, ${EXAMPLE_COUNT:-unchanged} examples"

# ---------------------------------------------------------------------------
# 3. Patch markdown files (content-based patterns, no line numbers)
# ---------------------------------------------------------------------------

# Core docs: all live stats get patched
CORE_DOCS=(
  README.md
  CONTRIBUTING.md
  AGENTS.md
  llms.txt
)

for doc in "${CORE_DOCS[@]}"; do
  [ -f "$doc" ] || continue

  if [ -n "$TEST_COUNT" ] && [ -n "$FILE_COUNT" ]; then
    sedi -E "s/[0-9]+ tests across [0-9]+ files/${TEST_COUNT} tests across ${FILE_COUNT} files/g" "$doc"
  fi

  if [ -n "$EXAMPLE_COUNT" ]; then
    sedi -E "s/[0-9]+ example programs/${EXAMPLE_COUNT} example programs/g" "$doc"
    sedi -E "s/Returns [0-9]+ example/Returns ${EXAMPLE_COUNT} example/g" "$doc"
  fi
done

# ROADMAP.md and FEATURE_SPEC.md have a mix of live stats and historical phase
# targets (e.g. "Define 10 example programs"). Only patch the live patterns:
if [ -n "$EXAMPLE_COUNT" ]; then
  for doc in ROADMAP.md FEATURE_SPEC.md; do
    [ -f "$doc" ] || continue
    sedi -E "s/→ [0-9]+ example programs/→ ${EXAMPLE_COUNT} example programs/g" "$doc"
    sedi -E "s/and [0-9]+ example programs as part of/and ${EXAMPLE_COUNT} example programs as part of/g" "$doc"
  done
fi

echo "Done. Updated docs with current stats."
