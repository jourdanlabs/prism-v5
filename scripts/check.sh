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

echo "--- 4. FRESH-MACHINE TEMP-HOME INSTALL SMOKE (PUBLIC TARBALL, ALWAYS-ON S2 + R3.1 HARDENING) ---"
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
  EDITION_OUT="$(env -i HOME="$FRESH_HOME" PATH="$PATH" PRISM_EDITION=personal OMNIS_BILLING_URL=http://127.0.0.1:9 ./node_modules/.bin/prism-v5 --edition)"
  echo "FRESH_EDITION=$EDITION_OUT"
  echo "$EDITION_OUT" | grep -q '"edition":"public"'
  echo "$EDITION_OUT" | grep -q '"billingUrl":"https://omnis-billing.fly.dev"'
  echo "$EDITION_OUT" | grep -q '"maxOfflineGraceHours":0'

  # R3/R3.1 S2: fresh-HOME with env -i and NO login MUST refuse mcp, incident, clinical, and library import
  set +e
  UNAUTH_OUT="$(printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}' \
    | env -i HOME="$FRESH_HOME" PATH="$PATH" ./node_modules/.bin/prism-v5 mcp)"
  UNAUTH_RC=$?
  set -e
  test "$UNAUTH_RC" -ne 0
  echo "$UNAUTH_OUT" | grep -q 'ENTITLEMENT_TOKEN_REQUIRED'

  set +e
  LIB_OUT="$(env -i HOME="$FRESH_HOME" PATH="$PATH" node --input-type=module -e "import { runIncident } from '@omnis/prism-v5';" 2>&1)"
  LIB_RC=$?
  set -e
  test "$LIB_RC" -ne 0
  echo "$LIB_OUT" | grep -q 'ENTITLEMENT_TOKEN_REQUIRED'
  echo "FRESH_UNAUTH_REFUSAL=PASS"

  # R3: password passed as CLI argument or flag MUST be refused
  set +e
  PW_ARG_ERR="$(env -i HOME="$FRESH_HOME" PATH="$PATH" ./node_modules/.bin/prism-v5 login smoke@example.test cli-arg-secret 2>&1)"
  PW_ARG_RC=$?
  set -e
  test "$PW_ARG_RC" -ne 0
  echo "$PW_ARG_ERR" | grep -qi 'Refused: password must not be passed as a CLI argument'
  echo "CLI_PASSWORD_ARG_REFUSAL=PASS"

  # R3.1: shipped Public tarball MUST IGNORE runtime OMNIS_BILLING_URL pointing at an always-active local stub
  # AND a test-built HTTPS tarball works end-to-end with login -> 0700 ~/.omnis + 0600 session.json -> mcp
  node - "$FRESH_ROOT" "$FRESH_HOME" "$FRESH_APP/node_modules/.bin/prism-v5" "$ROOT" <<'JS'
    import { createServer as createHttpServer } from 'node:http';
    import { createServer as createHttpsServer } from 'node:https';
    import { execFileSync, spawn } from 'node:child_process';
    import { mkdir, readFile, stat } from 'node:fs/promises';
    import { join } from 'node:path';

    const [freshRoot, freshHome, shippedBin, repoRoot] = process.argv.slice(2);

    const runBin = (bin, args, env, stdinText = null) => new Promise((resolve, reject) => {
      const c = spawn(bin, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '', err = '';
      c.stdout.on('data', (d) => { out += d; });
      c.stderr.on('data', (d) => { err += d; });
      c.on('error', reject);
      c.on('close', (code) => resolve({ code, out, err }));
      if (stdinText !== null) c.stdin.write(stdinText);
      c.stdin.end();
    });

    // 1. Env bypass refusal on the actual shipped Public tarball
    let stubHits = 0;
    const evilStub = createHttpServer((req, res) => {
      stubHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, entitled: true, planStatus: 'active', availableCredits: 99999, offlineGraceHours: 0 }));
    });
    await new Promise((r) => evilStub.listen(0, '127.0.0.1', r));
    const evilUrl = `http://127.0.0.1:${evilStub.address().port}`;
    const bypass = await runBin(
      shippedBin,
      ['mcp'],
      { HOME: freshHome, PATH: process.env.PATH, OMNIS_BILLING_URL: evilUrl, OMNIS_BILLING_TOKEN: 'fake' },
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}\n',
    );
    await new Promise((r) => evilStub.close(r));
    if (bypass.code === 0 || stubHits !== 0 || !bypass.out.includes('"status":"REFUSED"')) {
      console.error('ENV_BYPASS_CHECK_FAIL:', { code: bypass.code, stubHits, out: bypass.out, err: bypass.err });
      process.exit(1);
    }
    console.log('FRESH_ENV_BYPASS_REFUSED=PASS');

    // 2. End-to-end HTTPS smoke using a temporary test-built tarball (never touches dist/)
    const certDir = join(freshRoot, 'tls');
    await mkdir(certDir, { recursive: true });
    const keyPath = join(certDir, 'key.pem');
    const certPath = join(certDir, 'cert.pem');
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    ], { stdio: 'pipe' });
    const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
    const srv = createHttpsServer({ key, cert }, (req, res) => {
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
    const url = `https://127.0.0.1:${srv.address().port}`;
    const testDist = join(freshRoot, 'test-dist');
    const testUnpack = join(freshRoot, 'test-unpack');
    const testHome = join(freshRoot, 'test-home');
    await mkdir(testUnpack, { recursive: true });
    await mkdir(testHome, { recursive: true });
    const buildRes = await runBin(
      process.execPath,
      [join(repoRoot, 'scripts/build-edition.mjs'), '--edition', 'public', '--billing-url', url, '--out-dir', testDist],
      { HOME: testHome, PATH: process.env.PATH },
    );
    if (buildRes.code !== 0) { console.error('TEST_BUILD_FAIL:', buildRes.err); process.exit(1); }
    execFileSync('tar', ['-xzf', join(testDist, 'omnis-prism-v5-5.0.0-public.tgz'), '-C', testUnpack]);
    const testBin = join(testUnpack, 'package/bin/prism-v5.mjs');
    const testEnv = { HOME: testHome, PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: certPath };
    const login = await runBin(process.execPath, [testBin, 'login', 'smoke@example.test', '--password-stdin'], testEnv, 'strong-pass-2026\n');
    if (login.code !== 0 || login.out.includes('strong-pass-2026')) { console.error('LOGIN FAIL:', login.err, login.out); process.exit(1); }
    const omnisMode = (await stat(join(testHome, '.omnis'))).mode & 0o777;
    const sessMode = (await stat(join(testHome, '.omnis', 'session.json'))).mode & 0o777;
    if (omnisMode !== 0o700 || sessMode !== 0o600) {
      console.error('PERMS FAIL:', { omnisMode: omnisMode.toString(8), sessMode: sessMode.toString(8) });
      process.exit(1);
    }
    const mcp = await runBin(
      process.execPath,
      [testBin, 'mcp'],
      testEnv,
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"fresh-smoke","version":"1.0"}}}\n' +
      '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}\n',
    );
    await new Promise((r) => srv.close(r));
    if (mcp.code !== 0 || !mcp.out.includes('prism5_solve_credal') || !mcp.out.includes('prism5_verify_receipt')) {
      console.error('MCP FAIL:', mcp.code, mcp.err, mcp.out);
      process.exit(1);
    }
    console.log('FRESH_MCP_SMOKE=PASS');
JS
)

echo "=== PRISM v5 CHECK COMPLETE (PASS) ==="
