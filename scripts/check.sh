#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "=== PRISM v5 CHECK ==="
echo "COMMIT_SHA=$(git rev-parse HEAD 2>/dev/null || echo unknown)"
echo "GIT_DIRTY=$(git status --porcelain 2>/dev/null | wc -l | tr -d ' ')"

echo "--- 1. UNIT & PACKAGING TESTS ---"
npm test

echo "--- 2. KILLSHOT BENCHMARK ---"
npm run bench

echo "--- 3. BUILD & EDITION-SCAN PUBLIC + SALES ARTIFACTS ---"
node scripts/build-edition.mjs --edition public
node scripts/build-edition.mjs --edition sales

echo "--- 4. FRESH-MACHINE TEMP-HOME INSTALL SMOKE (PUBLIC TARBALL) ---"
FRESH_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/prism-v5-fresh-XXXXXX")"
trap 'rm -rf "$FRESH_ROOT"' EXIT
FRESH_HOME="$FRESH_ROOT/home"
FRESH_APP="$FRESH_ROOT/app"
mkdir -p "$FRESH_HOME" "$FRESH_APP"
cp "$ROOT/dist/omnis-prism-v5-5.0.0-public.tgz" "$FRESH_ROOT/pkg.tgz"

(
  cd "$FRESH_APP"
  HOME="$FRESH_HOME" npm init -y >/dev/null 2>&1
  HOME="$FRESH_HOME" npm install --no-audit --no-fund "$FRESH_ROOT/pkg.tgz" >/dev/null 2>&1
  EDITION_OUT="$(HOME="$FRESH_HOME" PRISM_EDITION=personal ./node_modules/.bin/prism-v5 --edition)"
  echo "FRESH_EDITION=$EDITION_OUT"
  echo "$EDITION_OUT" | grep -q '"edition":"public"'
  HOME="$FRESH_HOME" ./node_modules/.bin/prism-v5 --help >/dev/null
  HOME="$FRESH_HOME" ./node_modules/.bin/prism-v5 bench
  # Exercise MCP initialize + tools/list + clean exit on stdin close
  MCP_OUT="$(printf '%s\n%s\n' \
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"fresh-smoke","version":"1.0"}}}' \
    '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
    | HOME="$FRESH_HOME" ./node_modules/.bin/prism-v5 mcp)"
  echo "$MCP_OUT" | grep -q '"prism5_solve_credal"'
  echo "$MCP_OUT" | grep -q '"prism5_verify_receipt"'
  echo "FRESH_MCP_SMOKE=PASS"
)

echo "=== PRISM v5 CHECK COMPLETE (PASS) ==="
