#!/usr/bin/env bash
# update-doc-stats.sh — Keep the example count in markdown docs current.
# Called by .githooks/pre-commit. Uses content-based sed patterns (not line
# numbers) so it's resilient to doc restructuring.
#
# Skips entirely when no example files are staged. Pass --force to always recount.
#
# Test counts are deliberately not tracked: every branch that adds a test would
# rewrite the same doc lines and conflict on merge (#305). CI reports the count.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

FORCE=false
[ "${1:-}" = "--force" ] && FORCE=true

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

EXAMPLES_CHANGED=false

if [ "$FORCE" = true ]; then
  EXAMPLES_CHANGED=true
elif git rev-parse --is-inside-work-tree &>/dev/null; then
  # Check staged files for relevant changes
  STAGED=$(git diff --cached --name-only 2>/dev/null || true)
  echo "$STAGED" | grep -qE '^examples/[^/]+\.edict\.json$' && EXAMPLES_CHANGED=true
else
  # Not in a git repo (manual run) — recount everything
  EXAMPLES_CHANGED=true
fi

# ---------------------------------------------------------------------------
# 2. Gather actual counts (only when relevant files changed)
# ---------------------------------------------------------------------------

EXAMPLE_COUNT=""

if [ "$EXAMPLES_CHANGED" = true ]; then
  EXAMPLE_COUNT=$(find examples -maxdepth 1 -name '*.edict.json' -type f | wc -l | tr -d ' ')
fi

# Nothing changed — exit early
if [ -z "$EXAMPLE_COUNT" ]; then
  echo "Doc stats: no example changes staged, skipping update."
  exit 0
fi

echo "Stats: ${EXAMPLE_COUNT} examples"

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
  sedi -E "s/[0-9]+ example programs/${EXAMPLE_COUNT} example programs/g" "$doc"
  sedi -E "s/Returns [0-9]+ example/Returns ${EXAMPLE_COUNT} example/g" "$doc"
done

# ROADMAP.md and FEATURE_SPEC.md have a mix of live stats and historical phase
# targets (e.g. "Define 10 example programs"). Only patch the live patterns:
for doc in ROADMAP.md FEATURE_SPEC.md; do
  [ -f "$doc" ] || continue
  sedi -E "s/→ [0-9]+ example programs/→ ${EXAMPLE_COUNT} example programs/g" "$doc"
  sedi -E "s/and [0-9]+ example programs as part of/and ${EXAMPLE_COUNT} example programs as part of/g" "$doc"
done

echo "Done. Updated docs with current stats."
