import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { scanDirectory } from '../scripts/edition-scan.mjs';
import { verifyEntitlement } from '../src/entitlement.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('build-edition refuses unknown or missing edition names', () => {
  const bogus = spawnSync(process.execPath, [join(ROOT, 'scripts/build-edition.mjs'), '--edition', 'bogus'], {
    encoding: 'utf8',
  });
  assert.notEqual(bogus.status, 0);
  assert.match(bogus.stderr, /Refused: invalid edition/i);

  const missing = spawnSync(process.execPath, [join(ROOT, 'scripts/build-edition.mjs')], {
    encoding: 'utf8',
  });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Refused: invalid edition/i);
});

test('edition-scan catches forbidden personal, path, and client tokens and enforces BUSL LICENSE/NOTICE', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'prism-scan-test-'));
  try {
    // Missing LICENSE and NOTICE must fail
    await writeFile(join(dir, 'clean.js'), 'export const x = 1;\n', 'utf8');
    const noLic = await scanDirectory(dir, { requireLicense: true });
    assert.equal(noLic.ok, false);
    assert.ok(noLic.findings.some((f) => f.includes('LICENSE')));
    assert.ok(noLic.findings.some((f) => f.includes('NOTICE')));

    // Wrong license (e.g. MIT) must fail the BUSL Licensor check
    await writeFile(join(dir, 'LICENSE'), 'MIT License\n', 'utf8');
    await writeFile(join(dir, 'NOTICE'), 'PRISM v5 - Forseti Research\n', 'utf8');
    const wrongLic = await scanDirectory(dir, { requireLicense: true });
    assert.equal(wrongLic.ok, false);
    assert.ok(wrongLic.findings.some((f) => f.includes('Business Source License 1.1')));

    // Add valid BUSL LICENSE + NOTICE -> clean directory passes
    await writeFile(join(dir, 'LICENSE'), 'Business Source License 1.1\nLicensor: Forseti Research\n', 'utf8');
    await writeFile(join(dir, 'NOTICE'), 'PRISM v5 - Forseti Research\n', 'utf8');
    const clean = await scanDirectory(dir, { requireLicense: true });
    assert.equal(clean.ok, true);
    assert.equal(clean.findings.length, 0);

    // Every critical forbidden token must fail the scan (including bare username without /Users/ for P20)
    for (const sample of [
      'Bulma built this',
      'Hello Captain',
      'Pan persona',
      'Houston dusk',
      'Ohhyuk track',
      'sokpyeon',
      '/Users/someone/projects/foo',
      'chamber-soul-vault',
      'pan-cc',
      'Core-Mark',
      'TAMS',
      'PINLINE',
      'Caulifla',
      'caduceus',
      'lelandsequel',
      'jourdanlabs',
      'OMNIS-Brain',
    ]) {
      await writeFile(join(dir, 'leak.txt'), `${sample}\n`, 'utf8');
      const dirty = await scanDirectory(dir, { requireLicense: true });
      assert.equal(dirty.ok, false, `Expected scan to refuse sample: ${sample}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('built public and sales tarballs stamp build-time edition and ignore runtime env overrides', async () => {
  const work = await mkdtemp(join(tmpdir(), 'prism-editions-e2e-'));
  try {
    for (const edition of ['public', 'sales']) {
      execFileSync(process.execPath, [
        join(ROOT, 'scripts/build-edition.mjs'),
        '--edition',
        edition,
        '--out-dir',
        work,
      ], { encoding: 'utf8' });

      const tgz = join(work, `omnis-prism-v5-5.0.0-${edition}.tgz`);
      const unpack = join(work, `unpack-${edition}`);
      await mkdir(unpack, { recursive: true });
      execFileSync('tar', ['-xzf', tgz, '-C', unpack]);

      const pkgDir = join(unpack, 'package');
      const scan = await scanDirectory(pkgDir, { requireLicense: true });
      assert.equal(scan.ok, true, `Scan findings for ${edition}: ${scan.findings.join('; ')}`);

      // Runtime PRISM_EDITION=personal MUST NOT alter baked build-time edition or baked billingUrl
      const out = execFileSync(process.execPath, [join(pkgDir, 'bin/prism-v5.mjs'), '--edition'], {
        encoding: 'utf8',
        env: { HOME: work, PATH: process.env.PATH, PRISM_EDITION: 'personal' },
      });
      const parsed = JSON.parse(out);
      assert.equal(parsed.edition, edition);
      assert.equal(parsed.billingUrl, 'https://omnis-billing.fly.dev');
      assert.equal(parsed.maxOfflineGraceHours, 0);

      // Always-on S2 proof: with empty env (no token, no OMNIS_BILLING_URL) Public/Sales MUST refuse mcp
      const unauth = spawnSync(process.execPath, [join(pkgDir, 'bin/prism-v5.mjs'), 'mcp'], {
        encoding: 'utf8',
        env: { HOME: work, PATH: process.env.PATH },
        input: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}\n',
      });
      assert.notEqual(unauth.status, 0, `${edition} must refuse mcp without login`);
      assert.match(unauth.stdout, /ENTITLEMENT_TOKEN_REQUIRED/);

      // Self-forged offline-grace cache MUST NOT bypass default build-time cap (0h)
      const forgedHome = join(work, `forged-${edition}`);
      await mkdir(join(forgedHome, '.omnis'), { recursive: true });
      const forgedToken = 'forged-user-token';
      const forgedUrl = 'http://127.0.0.1:1';
      await writeFile(
        join(forgedHome, '.omnis', 'session.json'),
        JSON.stringify({ billingUrl: forgedUrl, email: 'forged@example.test', sessionToken: forgedToken }),
        'utf8',
      );
      await writeFile(
        join(forgedHome, '.omnis', 'entitlement-cache.json'),
        JSON.stringify({
          billingUrl: forgedUrl,
          tokenHash: createHash('sha256').update(forgedToken).digest('hex'),
          verifiedAtMs: Date.now(),
          offlineGraceHours: 999999,
        }),
        'utf8',
      );
      const forged = spawnSync(process.execPath, [join(pkgDir, 'bin/prism-v5.mjs'), 'mcp'], {
        encoding: 'utf8',
        env: { HOME: forgedHome, PATH: process.env.PATH, OMNIS_BILLING_URL: forgedUrl },
        input: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}\n',
      });
      assert.notEqual(forged.status, 0, `${edition} must refuse forged offline-grace cache when cap is 0`);
      assert.match(forged.stdout, /ENTITLEMENT_UNREACHABLE/);
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('build-edition reads BILLING_URL.txt for public/sales and stamps empty billingUrl for personal', async () => {
  const work = await mkdtemp(join(tmpdir(), 'prism-billing-file-'));
  try {
    const urlFile = join(work, 'BILLING_URL.txt');
    await writeFile(urlFile, 'https://omnis-billing.fly.dev/\n', 'utf8');

    for (const [edition, expectedUrl] of [
      ['public', 'https://omnis-billing.fly.dev'],
      ['sales', 'https://omnis-billing.fly.dev'],
      ['personal', ''],
    ]) {
      execFileSync(process.execPath, [
        join(ROOT, 'scripts/build-edition.mjs'),
        '--edition',
        edition,
        '--billing-url-file',
        urlFile,
        '--out-dir',
        work,
      ], { encoding: 'utf8', env: { HOME: work, PATH: process.env.PATH } });

      const tgz = join(work, `omnis-prism-v5-5.0.0-${edition}.tgz`);
      const unpack = join(work, `unpack-${edition}`);
      await mkdir(unpack, { recursive: true });
      execFileSync('tar', ['-xzf', tgz, '-C', unpack]);
      const pkgDir = join(unpack, 'package');
      const out = execFileSync(process.execPath, [join(pkgDir, 'bin/prism-v5.mjs'), '--edition'], {
        encoding: 'utf8',
        env: { HOME: work, PATH: process.env.PATH },
      });
      const parsed = JSON.parse(out);
      assert.equal(parsed.edition, edition);
      assert.equal(parsed.billingUrl, expectedUrl);
      assert.equal(parsed.maxOfflineGraceHours, 0);
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('CLI login refuses password on argv and accepts password via stdin', async () => {
  let loginCalls = 0;
  let lastPayload = null;
  const server = createServer((req, res) => {
    if (req.url === '/api/accounts/login' && req.method === 'POST') {
      loginCalls += 1;
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        lastPayload = JSON.parse(raw);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          account: { email: lastPayload.email, planStatus: 'active' },
          availableCredits: 15000,
          sessionToken: 'stdin-tok-1',
        }));
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const billingUrl = `http://127.0.0.1:${server.address().port}`;
  const work = await mkdtemp(join(tmpdir(), 'prism-login-cli-'));

  const runCli = (args, stdinText = null) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(ROOT, 'bin/prism-v5.mjs'), ...args], {
      env: { HOME: work, PATH: process.env.PATH, OMNIS_BILLING_URL: billingUrl },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    if (stdinText !== null) child.stdin.write(stdinText);
    child.stdin.end();
  });

  try {
    // Passing password as CLI argument MUST be refused before touching billing
    const argvLeak = await runCli(['login', 'user@example.test', 'leaked-password']);
    assert.notEqual(argvLeak.status, 0);
    assert.match(argvLeak.stderr, /password must not be passed as a CLI argument/i);
    assert.equal(loginCalls, 0);

    // Passing password via stdin MUST succeed and save 0600 session file
    const okStdin = await runCli(['login', 'user@example.test', '--password-stdin'], 'hidden-stdin-pass\n');
    assert.equal(okStdin.status, 0, okStdin.stderr);
    assert.equal(loginCalls, 1);
    assert.deepEqual(lastPayload, { email: 'user@example.test', password: 'hidden-stdin-pass' });
    const sessionPath = join(work, '.omnis', 'session.json');
    const saved = JSON.parse(await readFile(sessionPath, 'utf8'));
    assert.equal(saved.sessionToken, 'stdin-tok-1');
    const mode = (await stat(sessionPath)).mode & 0o777;
    assert.equal(mode, 0o600);
  } finally {
    server.close();
    await rm(work, { recursive: true, force: true });
  }
});

test('S2 entitlement check queries /api/entitlement, fails closed on inactive/401/missing token, binds grace to token, and clamps forged cache', async () => {
  let mode = 'active';
  const server = createServer((req, res) => {
    if (req.url !== '/api/entitlement') {
      res.writeHead(404).end();
      return;
    }
    if (req.headers.authorization !== 'Bearer valid-session-tok') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }
    if (mode === 'inactive') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, entitled: false, planStatus: 'cancelled', availableCredits: 0, offlineGraceHours: 0 }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, entitled: true, planStatus: 'active', availableCredits: 500, offlineGraceHours: 24 }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const billingUrl = `http://127.0.0.1:${port}`;
  const work = await mkdtemp(join(tmpdir(), 'prism-entitlement-'));
  const cachePath = join(work, 'entitlement-cache.json');

  try {
    // Missing token -> refused
    const noTok = await verifyEntitlement({ edition: 'public', billingUrl, billingToken: '', cachePath });
    assert.equal(noTok.ok, false);
    assert.equal(noTok.code, 'ENTITLEMENT_TOKEN_REQUIRED');

    // Invalid token -> 401 refused
    const badTok = await verifyEntitlement({ edition: 'public', billingUrl, billingToken: 'wrong', cachePath });
    assert.equal(badTok.ok, false);
    assert.equal(badTok.code, 'ENTITLEMENT_REFUSED');

    // Active plan -> allowed; default build cap (0h) clamps server offlineGraceHours to 0
    const okDefaultCap = await verifyEntitlement({ edition: 'public', billingUrl, billingToken: 'valid-session-tok', cachePath, nowMs: 1_000_000 });
    assert.equal(okDefaultCap.ok, true);
    assert.equal(okDefaultCap.planStatus, 'active');
    assert.equal(okDefaultCap.offlineGraceHours, 0);

    // Inactive plan -> refused fail-closed and cache cleared
    mode = 'inactive';
    const inactiveRes = await verifyEntitlement({ edition: 'public', billingUrl, billingToken: 'valid-session-tok', cachePath, nowMs: 1_001_000 });
    assert.equal(inactiveRes.ok, false);
    assert.equal(inactiveRes.code, 'ENTITLEMENT_INACTIVE');

    // Re-seed cache with build cap 24h, then shut server down
    mode = 'active';
    const seeded = await verifyEntitlement({
      edition: 'public',
      billingUrl,
      billingToken: 'valid-session-tok',
      cachePath,
      maxOfflineGraceHours: 24,
      nowMs: 2_000_000,
    });
    assert.equal(seeded.ok, true);
    assert.equal(seeded.offlineGraceHours, 24);
    await new Promise((r) => server.close(r));

    // Within 24h for the SAME token -> allowed
    const withinGrace = await verifyEntitlement({
      edition: 'public',
      billingUrl,
      billingToken: 'valid-session-tok',
      cachePath,
      maxOfflineGraceHours: 24,
      nowMs: 2_000_000 + 3_600_000,
    });
    assert.equal(withinGrace.ok, true);
    assert.equal(withinGrace.mode, 'offline-grace');

    // E04: another token MUST NOT reuse valid-session-tok's offline-grace cache
    const wrongTokenGrace = await verifyEntitlement({
      edition: 'public',
      billingUrl,
      billingToken: 'different-session-tok',
      cachePath,
      maxOfflineGraceHours: 24,
      nowMs: 2_000_000 + 3_600_000,
    });
    assert.equal(wrongTokenGrace.ok, false);
    assert.equal(wrongTokenGrace.code, 'ENTITLEMENT_UNREACHABLE');

    // E05: past 24h for the same token -> refused
    const expiredGrace = await verifyEntitlement({
      edition: 'public',
      billingUrl,
      billingToken: 'valid-session-tok',
      cachePath,
      maxOfflineGraceHours: 24,
      nowMs: 2_000_000 + 25 * 3_600_000,
    });
    assert.equal(expiredGrace.ok, false);
    assert.equal(expiredGrace.code, 'ENTITLEMENT_UNREACHABLE');

    // Self-forged cache with huge offlineGraceHours MUST be clamped to build-time cap (both 0h default and 24h cap)
    await writeFile(
      cachePath,
      JSON.stringify({
        billingUrl,
        tokenHash: createHash('sha256').update('valid-session-tok').digest('hex'),
        verifiedAtMs: 2_000_000,
        offlineGraceHours: 999999,
      }),
      'utf8',
    );
    const forgedDefaultCap = await verifyEntitlement({
      edition: 'public',
      billingUrl,
      billingToken: 'valid-session-tok',
      cachePath,
      nowMs: 2_000_000 + 1000,
    });
    assert.equal(forgedDefaultCap.ok, false);
    assert.equal(forgedDefaultCap.code, 'ENTITLEMENT_UNREACHABLE');

    const forgedOverCap = await verifyEntitlement({
      edition: 'public',
      billingUrl,
      billingToken: 'valid-session-tok',
      cachePath,
      maxOfflineGraceHours: 24,
      nowMs: 2_000_000 + 25 * 3_600_000,
    });
    assert.equal(forgedOverCap.ok, false);
    assert.equal(forgedOverCap.code, 'ENTITLEMENT_UNREACHABLE');
  } finally {
    try { server.close(); } catch {}
    await rm(work, { recursive: true, force: true });
  }
});
