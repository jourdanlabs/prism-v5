import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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

      // Always-on S2 proof: with empty env (no token, no OMNIS_BILLING_URL) Public/Sales MUST refuse mcp
      const unauth = spawnSync(process.execPath, [join(pkgDir, 'bin/prism-v5.mjs'), 'mcp'], {
        encoding: 'utf8',
        env: { HOME: work, PATH: process.env.PATH },
        input: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}\n',
      });
      assert.notEqual(unauth.status, 0, `${edition} must refuse mcp without login`);
      assert.match(unauth.stdout, /ENTITLEMENT_TOKEN_REQUIRED/);
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('S2 entitlement check queries /api/entitlement, fails closed on inactive/401/missing token, and respects offlineGraceHours', async () => {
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

    // Active plan -> allowed and cached
    const okRes = await verifyEntitlement({ edition: 'public', billingUrl, billingToken: 'valid-session-tok', cachePath, nowMs: 1_000_000 });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.planStatus, 'active');

    // Inactive plan -> refused fail-closed and cache cleared
    mode = 'inactive';
    const inactiveRes = await verifyEntitlement({ edition: 'public', billingUrl, billingToken: 'valid-session-tok', cachePath, nowMs: 1_001_000 });
    assert.equal(inactiveRes.ok, false);
    assert.equal(inactiveRes.code, 'ENTITLEMENT_INACTIVE');

    // Re-seed cache with active plan, then shut server down -> grace within 24h allowed, past 24h refused
    mode = 'active';
    assert.equal((await verifyEntitlement({ edition: 'public', billingUrl, billingToken: 'valid-session-tok', cachePath, nowMs: 2_000_000 })).ok, true);
    await new Promise((r) => server.close(r));

    const withinGrace = await verifyEntitlement({ edition: 'public', billingUrl, billingToken: 'valid-session-tok', cachePath, nowMs: 2_000_000 + 3_600_000 });
    assert.equal(withinGrace.ok, true);
    assert.equal(withinGrace.mode, 'offline-grace');

    const expiredGrace = await verifyEntitlement({ edition: 'public', billingUrl, billingToken: 'valid-session-tok', cachePath, nowMs: 2_000_000 + 25 * 3_600_000 });
    assert.equal(expiredGrace.ok, false);
    assert.equal(expiredGrace.code, 'ENTITLEMENT_UNREACHABLE');
  } finally {
    try { server.close(); } catch {}
    await rm(work, { recursive: true, force: true });
  }
});
