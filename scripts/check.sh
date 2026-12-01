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

echo "--- 4. FRESH-MACHINE TEMP-HOME INSTALL SMOKE (PUBLIC TARBALL, ALWAYS-ON S2) ---"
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
  EDITION_OUT="$(env -i HOME="$FRESH_HOME" PATH="$PATH" PRISM_EDITION=personal ./node_modules/.bin/prism-v5 --edition)"
  echo "FRESH_EDITION=$EDITION_OUT"
  echo "$EDITION_OUT" | grep -q '"edition":"public"'
  echo "$EDITION_OUT" | grep -q '"billingUrl":"https://omnis-billing.fly.dev"'
  echo "$EDITION_OUT" | grep -q '"maxOfflineGraceHours":0'

  # R3 S2: fresh-HOME with env -i and NO login MUST refuse mcp
  set +e
  UNAUTH_OUT="$(printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}' \
    | env -i HOME="$FRESH_HOME" PATH="$PATH" ./node_modules/.bin/prism-v5 mcp)"
  UNAUTH_RC=$?
  set -e
  test "$UNAUTH_RC" -ne 0
  echo "$UNAUTH_OUT" | grep -q 'ENTITLEMENT_TOKEN_REQUIRED'
  echo "FRESH_UNAUTH_REFUSAL=PASS"

  # R3: password passed as CLI argument MUST be refused
  set +e
  PW_ARG_ERR="$(env -i HOME="$FRESH_HOME" PATH="$PATH" ./node_modules/.bin/prism-v5 login smoke@example.test cli-arg-secret 2>&1)"
  PW_ARG_RC=$?
  set -e
  test "$PW_ARG_RC" -ne 0
  echo "$PW_ARG_ERR" | grep -qi 'Refused: password must not be passed as a CLI argument'
  echo "CLI_PASSWORD_ARG_REFUSAL=PASS"

  # R3 S2: after login on active plan (password via stdin), mcp works cleanly
  node - "$FRESH_HOME" "$FRESH_APP/node_modules/.bin/prism-v5" <<'JS'
    import { createServer } from 'node:http';
    import { spawn } from 'node:child_process';
    const [home, bin] = process.argv.slice(2);
    const srv = createServer((req, res) => {
      if (req.url === '/api/accounts/login' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, account: { email: 'smoke@example.test', planStatus: 'active' }, availableCredits: 15000, sessionToken: 'smoke-tok-1' }));
        return;
      }
      if (req.url === '/api/entitlement' && req.headers.authorization === 'Bearer smoke-tok-1') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, entitled: true, planStatus: 'active', availableCredits: 15000, offlineGraceHours: 0 }));
        return;
      }
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${srv.address().port}`;
    const runBin = (args, stdinText = null) => new Promise((resolve, reject) => {
      const c = spawn(bin, args, { env: { HOME: home, PATH: process.env.PATH, OMNIS_BILLING_URL: url }, stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '', err = '';
      c.stdout.on('data', (d) => { out += d; });
      c.stderr.on('data', (d) => { err += d; });
      c.on('error', reject);
      c.on('close', (code) => resolve({ code, out, err }));
      if (stdinText) c.stdin.write(stdinText);
      c.stdin.end();
    });
    const login = await runBin(['login', 'smoke@example.test', '--password-stdin'], 'strong-pass-2026\n');
    if (login.code !== 0) { console.error('LOGIN FAIL:', login.err, login.out); process.exit(1); }
    const mcp = await runBin(['mcp'],
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"fresh-smoke","version":"1.0"}}}\n' +
      '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}\n');
    srv.close();
    if (mcp.code !== 0 || !mcp.out.includes('prism5_solve_credal') || !mcp.out.includes('prism5_verify_receipt')) {
      console.error('MCP FAIL:', mcp.code, mcp.err, mcp.out);
      process.exit(1);
    }
    console.log('FRESH_MCP_SMOKE=PASS');
JS
)

echo "=== PRISM v5 CHECK COMPLETE (PASS) ==="
