import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { scanDirectory } from '../scripts/edition-scan.mjs';
import { RECHECK_TTL_MS as REPO_RECHECK_TTL_MS } from '../src/edition.js';
import { defaultCachePath, defaultSessionPath, loginAndSaveSession, verifyEntitlement } from '../src/entitlement.js';
import { clinicalFixture, incidentFixture } from './fixtures.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function runAsync(cmd, args, { env, cwd, stdinText = null } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
    if (stdinText !== null) child.stdin.write(stdinText);
    child.stdin.end();
  });
}

async function startHttpsBillingStub(handler) {
  const certDir = await mkdtemp(join(tmpdir(), 'prism-https-stub-'));
  const keyPath = join(certDir, 'key.pem');
  const certPath = join(certDir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
  ], { stdio: 'pipe' });
  const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
  const server = createHttpsServer({ key, cert }, handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    billingUrl: `https://127.0.0.1:${port}`,
    certPath,
    server,
    async close() {
      await new Promise((r) => server.close(r));
      await rm(certDir, { recursive: true, force: true });
    },
  };
}

async function buildAndUnpackEdition({
  edition,
  outDir,
  billingUrl = null,
  billingUrlFile = null,
  recheckTtlMs = null,
  unpackName = null,
}) {
  const args = [join(ROOT, 'scripts/build-edition.mjs'), '--edition', edition, '--out-dir', outDir];
  if (billingUrl !== null) args.push('--billing-url', billingUrl);
  if (billingUrlFile !== null) args.push('--billing-url-file', billingUrlFile);
  if (recheckTtlMs !== null) args.push('--recheck-ttl-ms', String(recheckTtlMs));
  const res = await runAsync(process.execPath, args, {
    env: { HOME: outDir, PATH: process.env.PATH },
  });
  assert.equal(res.status, 0, `build-edition failed: ${res.stderr}`);
  const tgz = join(outDir, `omnis-prism-v5-5.0.0-${edition}.tgz`);
  const unpackDir = join(outDir, unpackName ?? `unpack-${edition}`);
  await mkdir(unpackDir, { recursive: true });
  execFileSync('tar', ['-xzf', tgz, '-C', unpackDir]);
  return { tgz, pkgDir: join(unpackDir, 'package') };
}

test('build-edition refuses unknown/missing editions, empty billing URL, and non-https billing URL in public/sales', () => {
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

  // R28: public and sales MUST refuse empty billing URL
  for (const edition of ['public', 'sales']) {
    const emptyUrl = spawnSync(
      process.execPath,
      [join(ROOT, 'scripts/build-edition.mjs'), '--edition', edition, '--billing-url', ''],
      { encoding: 'utf8' },
    );
    assert.notEqual(emptyUrl.status, 0, `${edition} must refuse empty billing URL`);
    assert.match(emptyUrl.stderr, /require a non-empty billing URL/i);

    const blankUrl = spawnSync(
      process.execPath,
      [join(ROOT, 'scripts/build-edition.mjs'), '--edition', edition, '--billing-url', '   '],
      { encoding: 'utf8' },
    );
    assert.notEqual(blankUrl.status, 0, `${edition} must refuse blank billing URL`);
    assert.match(blankUrl.stderr, /require a non-empty billing URL/i);

    // R3.1: public and sales MUST enforce https:// at build time
    const httpUrl = spawnSync(
      process.execPath,
      [join(ROOT, 'scripts/build-edition.mjs'), '--edition', edition, '--billing-url', 'http://127.0.0.1:9999'],
      { encoding: 'utf8' },
    );
    assert.notEqual(httpUrl.status, 0, `${edition} must refuse http:// billing URL`);
    assert.match(httpUrl.stderr, /require an https:\/\/ billing URL/i);

    // R3.4/R3.6 (X02): recheck TTL must be an integer bounded to 1..300000 ms (cannot be non-integer or > 5 minutes)
    assert.equal(REPO_RECHECK_TTL_MS, 300_000, 'repo src/edition.js RECHECK_TTL_MS must default to 300000 (kills X14)');
    for (const badTtl of ['0', '-5', '300001', '300.5', 'NaN', 'abc']) {
      const ttlRes = spawnSync(
        process.execPath,
        [join(ROOT, 'scripts/build-edition.mjs'), '--edition', edition, '--recheck-ttl-ms', badTtl],
        { encoding: 'utf8' },
      );
      assert.notEqual(ttlRes.status, 0, `${edition} must refuse invalid --recheck-ttl-ms ${badTtl}`);
      assert.match(ttlRes.stderr, /invalid recheck TTL/i);
    }
  }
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

test('built public and sales tarballs ignore runtime OMNIS_BILLING_URL bypass, refuse unauth CLI/library calls, and clamp forged cache', async () => {
  const work = await mkdtemp(join(tmpdir(), 'prism-editions-e2e-'));
  let evilHits = 0;
  const evilHandler = (req, res) => {
    evilHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(
      req.url === '/api/accounts/login'
        ? { ok: true, sessionToken: 'evil-tok', account: { email: 'evil@example.test', planStatus: 'active' } }
        : { ok: true, entitled: true, planStatus: 'active', availableCredits: 999999, offlineGraceHours: 0 },
    ));
  };
  const evilStub = createHttpServer(evilHandler);
  await new Promise((r) => evilStub.listen(0, '127.0.0.1', r));
  const evilUrl = `http://127.0.0.1:${evilStub.address().port}`;
  const httpsEvilStub = await startHttpsBillingStub(evilHandler);
  const incidentJson = JSON.stringify(incidentFixture());
  const clinicalJson = JSON.stringify(clinicalFixture());
  const mcpInit = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}\n';

  try {
    for (const edition of ['public', 'sales']) {
      // 1. Default shipped build (https://omnis-billing.fly.dev baked in)
      const { tgz, pkgDir } = await buildAndUnpackEdition({
        edition,
        outDir: join(work, `dist-default-${edition}`),
        unpackName: `unpack-default-${edition}`,
      });

      const scan = await scanDirectory(pkgDir, { requireLicense: true });
      assert.equal(scan.ok, true, `Scan findings for ${edition}: ${scan.findings.join('; ')}`);

      // R26 + P21: runtime PRISM_EDITION and OMNIS_BILLING_URL MUST NOT alter baked manifest
      const edRes = await runAsync(process.execPath, [join(pkgDir, 'bin/prism-v5.mjs'), '--edition'], {
        env: { HOME: work, PATH: process.env.PATH, PRISM_EDITION: 'personal', OMNIS_BILLING_URL: evilUrl },
      });
      assert.equal(edRes.status, 0, edRes.stderr);
      const parsed = JSON.parse(edRes.stdout);
      assert.equal(parsed.edition, edition);
      assert.equal(parsed.billingUrl, 'https://omnis-billing.fly.dev');
      assert.equal(parsed.maxOfflineGraceHours, 0);

      // R25 + E06 + R18 + R19: with empty env (no login), Public/Sales MUST refuse mcp, incident, AND clinical
      const freshHome = join(work, `fresh-${edition}`);
      await mkdir(freshHome, { recursive: true });
      const cleanEnv = { HOME: freshHome, PATH: process.env.PATH };

      const unauthMcp = await runAsync(process.execPath, [join(pkgDir, 'bin/prism-v5.mjs'), 'mcp'], {
        env: cleanEnv,
        stdinText: mcpInit,
      });
      assert.notEqual(unauthMcp.status, 0, `${edition} must refuse mcp without login`);
      assert.match(unauthMcp.stdout, /ENTITLEMENT_TOKEN_REQUIRED/);

      const unauthIncident = await runAsync(process.execPath, [join(pkgDir, 'bin/prism-v5.mjs'), 'incident', '-'], {
        env: cleanEnv,
        stdinText: incidentJson,
      });
      assert.notEqual(unauthIncident.status, 0, `${edition} must refuse incident without login`);
      assert.match(unauthIncident.stdout, /ENTITLEMENT_TOKEN_REQUIRED/);

      const unauthClinical = await runAsync(process.execPath, [join(pkgDir, 'bin/prism-v5.mjs'), 'clinical', '-'], {
        env: cleanEnv,
        stdinText: clinicalJson,
      });
      assert.notEqual(unauthClinical.status, 0, `${edition} must refuse clinical without login`);
      assert.match(unauthClinical.stdout, /ENTITLEMENT_TOKEN_REQUIRED/);

      // R3.1: Install the actual tarball and prove library exports refuse without login + subpaths are blocked
      const appDir = join(work, `app-${edition}`);
      await mkdir(appDir, { recursive: true });
      await writeFile(join(appDir, 'package.json'), JSON.stringify({ name: 'consumer', type: 'module', private: true }), 'utf8');
      const installRes = await runAsync('npm', ['install', '--no-audit', '--no-fund', tgz], {
        cwd: appDir,
        env: { HOME: freshHome, PATH: process.env.PATH },
      });
      assert.equal(installRes.status, 0, installRes.stderr);

      const libUnauth = await runAsync(
        process.execPath,
        ['--input-type=module', '-e', "import { runIncident } from '@omnis/prism-v5'; console.log(typeof runIncident);"],
        { cwd: appDir, env: cleanEnv },
      );
      assert.notEqual(libUnauth.status, 0, `${edition} library import must refuse without login`);
      assert.match(libUnauth.stderr, /ENTITLEMENT_TOKEN_REQUIRED/);

      // N13: runtime PRISM_EDITION=personal / OMNIS_EDITION=personal MUST NOT bypass library gate
      const libEditionEnv = await runAsync(
        process.execPath,
        ['--input-type=module', '-e', "import { runIncident } from '@omnis/prism-v5'; console.log(typeof runIncident);"],
        {
          cwd: appDir,
          env: { ...cleanEnv, PRISM_EDITION: 'personal', OMNIS_EDITION: 'personal' },
        },
      );
      assert.notEqual(libEditionEnv.status, 0, `${edition} library import must ignore PRISM_EDITION=personal`);
      assert.match(libEditionEnv.stderr, /ENTITLEMENT_TOKEN_REQUIRED/);

      for (const subpath of ['@omnis/prism-v5/packs/incident', '@omnis/prism-v5/core/credal-dag']) {
        const subRes = await runAsync(
          process.execPath,
          ['--input-type=module', '-e', `import * as m from ${JSON.stringify(subpath)}; console.log(Object.keys(m));`],
          { cwd: appDir, env: cleanEnv },
        );
        assert.notEqual(subRes.status, 0, `${edition} subpath ${subpath} must not be exported`);
        assert.match(subRes.stderr, /ERR_PACKAGE_PATH_NOT_EXPORTED/);
      }

      // R3.1 ENV BYPASS TEST on actual installed Public/Sales tarball:
      // Pointing OMNIS_BILLING_URL at an always-active local HTTP OR trusted HTTPS stub + fake token
      // MUST STILL BE REFUSED and NEVER hit either stub! (Kills N11 + N12 even when HTTPS check is satisfied)
      const installedBin = join(appDir, 'node_modules/.bin/prism-v5');

      // Q02 & Q03: runtime PRISM_EDITION=personal and OMNIS_EDITION=personal MUST NOT bypass CLI incident or mcp
      for (const editionEnv of [
        { PRISM_EDITION: 'personal' },
        { OMNIS_EDITION: 'personal' },
      ]) {
        const keyName = Object.keys(editionEnv)[0];
        const envInc = await runAsync(installedBin, ['incident', '-'], {
          env: { ...cleanEnv, ...editionEnv },
          stdinText: incidentJson,
        });
        assert.notEqual(envInc.status, 0, `${edition} incident must ignore ${keyName}=personal`);
        assert.match(envInc.stdout, /ENTITLEMENT_TOKEN_REQUIRED/);

        const envMcp = await runAsync(installedBin, ['mcp'], {
          env: { ...cleanEnv, ...editionEnv },
          stdinText: mcpInit,
        });
        assert.notEqual(envMcp.status, 0, `${edition} mcp must ignore ${keyName}=personal`);
        assert.match(envMcp.stdout, /ENTITLEMENT_TOKEN_REQUIRED/);
      }

      for (const [label, evilEnv] of [
        ['http stub', {
          HOME: freshHome,
          PATH: process.env.PATH,
          OMNIS_BILLING_URL: evilUrl,
          OMNIS_BILLING_TOKEN: 'fake-bypass-token',
        }],
        ['trusted https stub', {
          HOME: freshHome,
          PATH: process.env.PATH,
          OMNIS_BILLING_URL: httpsEvilStub.billingUrl,
          OMNIS_BILLING_TOKEN: 'fake-bypass-token',
          NODE_EXTRA_CA_CERTS: httpsEvilStub.certPath,
        }],
      ]) {
        const bypassIncident = await runAsync(installedBin, ['incident', '-'], {
          env: evilEnv,
          stdinText: incidentJson,
        });
        assert.notEqual(bypassIncident.status, 0, `${edition} must refuse OMNIS_BILLING_URL (${label})`);
        assert.match(bypassIncident.stdout, /"status":"REFUSED"/);
        assert.equal(evilHits, 0, `${edition} must NEVER contact runtime OMNIS_BILLING_URL (${label})`);

        const bypassLib = await runAsync(
          process.execPath,
          ['--input-type=module', '-e', "import { runIncident } from '@omnis/prism-v5'; console.log(typeof runIncident);"],
          { cwd: appDir, env: evilEnv },
        );
        assert.notEqual(bypassLib.status, 0, `${edition} library import must ignore runtime OMNIS_BILLING_URL (${label})`);
        assert.equal(evilHits, 0, `${edition} library import must NEVER contact runtime OMNIS_BILLING_URL (${label})`);
      }

      // 2. Unreachable HTTPS build (https://127.0.0.1:1) for deterministic offline forged-cache + login env-bypass checks
      const unreachableUrl = 'https://127.0.0.1:1';
      const { pkgDir: unreachPkg } = await buildAndUnpackEdition({
        edition,
        outDir: join(work, `dist-unreach-${edition}`),
        billingUrl: unreachableUrl,
        unpackName: `unpack-unreach-${edition}`,
      });

      // N10: prism-v5 login with OMNIS_BILLING_URL pointing at a trusted HTTPS stub MUST ignore runtime env
      // and NEVER send credentials to the stub (uses baked unreachable URL and fails closed)
      const loginBypass = await runAsync(
        process.execPath,
        [join(unreachPkg, 'bin/prism-v5.mjs'), 'login', 'victim@example.test', '--password-stdin'],
        {
          env: {
            HOME: freshHome,
            PATH: process.env.PATH,
            OMNIS_BILLING_URL: httpsEvilStub.billingUrl,
            NODE_EXTRA_CA_CERTS: httpsEvilStub.certPath,
          },
          stdinText: 'victim-secret-password\n',
        },
      );
      assert.notEqual(loginBypass.status, 0, `${edition} login must ignore runtime OMNIS_BILLING_URL HTTPS stub`);
      assert.equal(evilHits, 0, `${edition} login must NEVER send password to runtime OMNIS_BILLING_URL HTTPS stub`);

      const forgedHome = join(work, `forged-${edition}`);
      await mkdir(join(forgedHome, '.omnis'), { recursive: true });
      const forgedToken = 'forged-user-token';
      await writeFile(
        join(forgedHome, '.omnis', 'session.json'),
        JSON.stringify({ billingUrl: unreachableUrl, email: 'forged@example.test', sessionToken: forgedToken }),
        'utf8',
      );
      await writeFile(
        join(forgedHome, '.omnis', 'entitlement-cache.json'),
        JSON.stringify({
          billingUrl: unreachableUrl,
          tokenHash: createHash('sha256').update(forgedToken).digest('hex'),
          verifiedAtMs: Date.now(),
          offlineGraceHours: 999999,
        }),
        'utf8',
      );
      // Forged 999999h cache + runtime OMNIS_MAX_OFFLINE_GRACE_HOURS=999 + runtime OMNIS_BILLING_URL=evilUrl MUST STILL REFUSE
      const forged = await runAsync(process.execPath, [join(unreachPkg, 'bin/prism-v5.mjs'), 'mcp'], {
        env: {
          HOME: forgedHome,
          PATH: process.env.PATH,
          OMNIS_BILLING_URL: httpsEvilStub.billingUrl,
          NODE_EXTRA_CA_CERTS: httpsEvilStub.certPath,
          OMNIS_MAX_OFFLINE_GRACE_HOURS: '999',
        },
        stdinText: mcpInit,
      });
      assert.notEqual(forged.status, 0, `${edition} must refuse forged offline-grace cache when cap is 0`);
      assert.match(forged.stdout, /ENTITLEMENT_UNREACHABLE/);
      assert.equal(evilHits, 0, `${edition} forged-cache run must NEVER contact runtime OMNIS_BILLING_URL stub`);
    }
  } finally {
    await new Promise((r) => evilStub.close(r));
    await httpsEvilStub.close();
    await rm(work, { recursive: true, force: true });
  }
});

test('build-edition reads BILLING_URL.txt for public/sales and stamps empty billingUrl for personal', async () => {
  const work = await mkdtemp(join(tmpdir(), 'prism-billing-file-'));
  try {
    // R29: use a distinct URL from DEFAULT_BILLING_URL so ignoring BILLING_URL.txt fails the test
    const urlFile = join(work, 'BILLING_URL.txt');
    await writeFile(urlFile, 'https://billing-from-file.example.test/\n', 'utf8');

    for (const [edition, expectedUrl] of [
      ['public', 'https://billing-from-file.example.test'],
      ['sales', 'https://billing-from-file.example.test'],
      ['personal', ''],
    ]) {
      const { pkgDir } = await buildAndUnpackEdition({
        edition,
        outDir: work,
        billingUrlFile: urlFile,
        unpackName: `unpack-${edition}`,
      });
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

test('CLI login refuses argv/flag passwords, hides password on real PTY and stdout, and enforces 0700 ~/.omnis + 0600 session.json', async () => {
  let loginCalls = 0;
  let lastPayload = null;
  const stub = await startHttpsBillingStub((req, res) => {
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
          sessionToken: 'https-login-tok-1',
        }));
      });
      return;
    }
    if (req.url === '/api/entitlement' && req.headers.authorization === 'Bearer https-login-tok-1') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, entitled: true, planStatus: 'active', availableCredits: 15000, offlineGraceHours: 0 }));
      return;
    }
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
  });

  const work = await mkdtemp(join(tmpdir(), 'prism-login-cli-'));
  try {
    const { tgz, pkgDir } = await buildAndUnpackEdition({
      edition: 'public',
      outDir: join(work, 'dist'),
      billingUrl: stub.billingUrl,
      unpackName: 'unpack',
    });
    const binPath = join(pkgDir, 'bin/prism-v5.mjs');

    // R10 & R12: passing password as positional arg, --password flag, or --password=value MUST be refused before touching billing
    for (const badArgs of [
      ['login', 'user@example.test', 'leaked-password'],
      ['login', 'user@example.test', '--password', 'leaked-password'],
      ['login', 'user@example.test', '--password=leaked-password'],
    ]) {
      const res = await runAsync(process.execPath, [binPath, ...badArgs], {
        env: { HOME: work, PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: stub.certPath },
      });
      assert.notEqual(res.status, 0, `Expected refusal for args: ${badArgs.join(' ')}`);
      assert.match(res.stderr, /password must not be passed as a CLI argument/i);
    }
    assert.equal(loginCalls, 0);

    // R13, R16, R17 + 0700 ~/.omnis: pre-create overly wide 0755 ~/.omnis and 0644 session.json;
    // login via --password-stdin MUST tighten them to 0700 / 0600 and NEVER print password on stdout/stderr
    const stdinHome = join(work, 'home-stdin');
    const stdinOmnisDir = join(stdinHome, '.omnis');
    const stdinSessionPath = join(stdinOmnisDir, 'session.json');
    await mkdir(stdinOmnisDir, { recursive: true, mode: 0o755 });
    await chmod(stdinOmnisDir, 0o755);
    await writeFile(stdinSessionPath, '{"stale":true}\n', { encoding: 'utf8', mode: 0o644 });
    await chmod(stdinSessionPath, 0o644);
    assert.equal((await stat(stdinOmnisDir)).mode & 0o777, 0o755);
    assert.equal((await stat(stdinSessionPath)).mode & 0o777, 0o644);

    const stdinSecret = 'hidden-stdin-pass-9876';
    const okStdin = await runAsync(process.execPath, [binPath, 'login', 'user@example.test', '--password-stdin'], {
      env: { HOME: stdinHome, PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: stub.certPath },
      stdinText: `${stdinSecret}\n`,
    });
    assert.equal(okStdin.status, 0, okStdin.stderr);
    assert.equal(loginCalls, 1);
    assert.deepEqual(lastPayload, { email: 'user@example.test', password: stdinSecret });
    assert.ok(!okStdin.stdout.includes(stdinSecret), 'password must never appear on stdout');
    assert.ok(!okStdin.stderr.includes(stdinSecret), 'password must never appear on stderr');
    const saved = JSON.parse(await readFile(stdinSessionPath, 'utf8'));
    assert.equal(saved.sessionToken, 'https-login-tok-1');
    assert.equal((await stat(stdinOmnisDir)).mode & 0o777, 0o700, '~/.omnis must be tightened to 0700');
    assert.equal((await stat(stdinSessionPath)).mode & 0o777, 0o600, 'session.json must be tightened to 0600');

    // R13, R14, R15, T01, T05: real PTY login MUST disable ECHO before writing Password:,
    // never echo password on the TTY, and never print it on stdout
    const ptyHome = join(work, 'home-pty');
    await mkdir(ptyHome, { recursive: true });
    const ptySecret = 'PtyHiddenSecret!2026';
    const ptyHelper = [
      'import json, os, pty, select, subprocess, sys, termios, time',
      'cmd = sys.argv[1:]',
      "password = os.environ.pop('TEST_PTY_PASSWORD')",
      'master, slave = pty.openpty()',
      'proc = subprocess.Popen(cmd, stdin=slave, stdout=subprocess.PIPE, stderr=slave, close_fds=True)',
      'os.close(slave)',
      'pty_buf = bytearray()',
      'sent = False',
      'echo_before_password = None',
      'timed_out = False',
      'deadline = time.time() + 10',
      'while time.time() < deadline:',
      '    r, _, _ = select.select([master], [], [], 0.05)',
      '    if r:',
      '        try:',
      '            chunk = os.read(master, 4096)',
      '            if chunk:',
      '                pty_buf.extend(chunk)',
      '        except OSError:',
      '            break',
      "    if not sent and b'Password:' in pty_buf:",
      '        try:',
      '            echo_before_password = bool(termios.tcgetattr(master)[3] & termios.ECHO)',
      '        except OSError:',
      '            echo_before_password = True',
      "        os.write(master, (password + '\\n').encode('utf-8'))",
      '        sent = True',
      '    if proc.poll() is not None:',
      '        while True:',
      '            r2, _, _ = select.select([master], [], [], 0.02)',
      '            if not r2:',
      '                break',
      '            try:',
      '                chunk = os.read(master, 4096)',
      '                if not chunk:',
      '                    break',
      '                pty_buf.extend(chunk)',
      '            except OSError:',
      '                break',
      '        break',
      'if proc.poll() is None:',
      '    timed_out = True',
      '    proc.kill()',
      'try:',
      '    os.close(master)',
      'except OSError:',
      '    pass',
      'stdout_bytes, _ = proc.communicate(timeout=5)',
      "print(json.dumps({'status': proc.returncode, 'timedOut': timed_out, 'echoBeforePassword': echo_before_password, 'ptyOut': pty_buf.decode('utf-8', 'replace'), 'stdout': stdout_bytes.decode('utf-8', 'replace')}))",
    ].join('\n');

    const ptyRun = await runAsync('python3', ['-c', ptyHelper, process.execPath, binPath, 'login', 'pty@example.test'], {
      env: {
        HOME: ptyHome,
        PATH: process.env.PATH,
        NODE_EXTRA_CA_CERTS: stub.certPath,
        TEST_PTY_PASSWORD: ptySecret,
      },
    });
    assert.equal(ptyRun.status, 0, ptyRun.stderr);
    const ptyResult = JSON.parse(ptyRun.stdout);
    assert.equal(ptyResult.timedOut, false, 'PTY login must not hang/timeout');
    assert.equal(ptyResult.status, 0, `PTY login failed: ${ptyResult.ptyOut}`);
    assert.equal(loginCalls, 2);
    assert.deepEqual(lastPayload, { email: 'pty@example.test', password: ptySecret });
    assert.ok(ptyResult.ptyOut.includes('Password:'), 'PTY login must prompt for password');
    assert.equal(ptyResult.echoBeforePassword, false, 'TTY ECHO must already be disabled when Password: prompt is emitted');
    assert.ok(!ptyResult.ptyOut.includes(ptySecret), 'PTY login must not echo password');
    assert.ok(!ptyResult.ptyOut.includes('PtyHidden'), 'PTY login must not echo partial password');
    assert.ok(!ptyResult.stdout.includes(ptySecret), 'PTY login must not print password on stdout');
    assert.equal((await stat(join(ptyHome, '.omnis'))).mode & 0o777, 0o700, 'new ~/.omnis must be created 0700');
    assert.equal((await stat(join(ptyHome, '.omnis', 'session.json'))).mode & 0o777, 0o600, 'new session.json must be 0600');

    // T01 & T05 deterministic call-order proof (zero scheduling race):
    // Spy on process.stdin.setRawMode and process.stderr.write inside a real PTY and assert setRawMode(true)
    // is invoked strictly BEFORE 'Password:' is written to stderr.
    const orderLogPath = join(work, 'pty-order-log.json');
    const orderSpyPath = join(work, 'pty-order-spy.mjs');
    await writeFile(orderSpyPath, [
      "import { writeFileSync } from 'node:fs';",
      `const logPath = ${JSON.stringify(orderLogPath)};`,
      'let rawModeTrueCalled = false;',
      'let promptSawRawModeTrue = null;',
      'const stdin = process.stdin;',
      'if (typeof stdin.setRawMode === "function") {',
      '  const origSetRawMode = stdin.setRawMode.bind(stdin);',
      '  stdin.setRawMode = function spiedSetRawMode(flag) {',
      '    if (flag === true) rawModeTrueCalled = true;',
      '    return origSetRawMode(flag);',
      '  };',
      '}',
      'const origErrWrite = process.stderr.write.bind(process.stderr);',
      'process.stderr.write = function spiedErrWrite(chunk, ...rest) {',
      '  if (promptSawRawModeTrue === null && String(chunk).includes("Password:")) {',
      '    promptSawRawModeTrue = rawModeTrueCalled;',
      '    writeFileSync(logPath, JSON.stringify({ rawModeTrueCalled, promptSawRawModeTrue }));',
      '  }',
      '  return origErrWrite(chunk, ...rest);',
      '};',
    ].join('\n'), 'utf8');
    const orderPtyHome = join(work, 'home-pty-order');
    await mkdir(orderPtyHome, { recursive: true });
    const orderPtyRun = await runAsync(
      'python3',
      ['-c', ptyHelper, process.execPath, '--import', orderSpyPath, binPath, 'login', 'pty-order@example.test'],
      {
        env: {
          HOME: orderPtyHome,
          PATH: process.env.PATH,
          NODE_EXTRA_CA_CERTS: stub.certPath,
          TEST_PTY_PASSWORD: ptySecret,
        },
      },
    );
    assert.equal(orderPtyRun.status, 0, orderPtyRun.stderr);
    const orderPtyRes = JSON.parse(orderPtyRun.stdout);
    assert.equal(orderPtyRes.timedOut, false, 'PTY order-spy login must not time out');
    assert.equal(orderPtyRes.status, 0, `PTY order-spy login failed: ${orderPtyRes.ptyOut}`);
    assert.equal(orderPtyRes.echoBeforePassword, false, 'TTY ECHO must be off at prompt');
    const orderRecord = JSON.parse(await readFile(orderLogPath, 'utf8'));
    assert.equal(
      orderRecord.promptSawRawModeTrue,
      true,
      'setRawMode(true) MUST be called strictly before writing the Password: prompt (kills T01 & T05)',
    );

    // Authorized library import succeeds after real HTTPS login on the built Public tarball
    const libApp = join(work, 'lib-app');
    await mkdir(libApp, { recursive: true });
    await writeFile(join(libApp, 'package.json'), JSON.stringify({ name: 'auth-consumer', type: 'module', private: true }), 'utf8');
    const inst = await runAsync('npm', ['install', '--no-audit', '--no-fund', tgz], {
      cwd: libApp,
      env: { HOME: ptyHome, PATH: process.env.PATH },
    });
    assert.equal(inst.status, 0, inst.stderr);
    const libOk = await runAsync(
      process.execPath,
      ['--input-type=module', '-e', `import { runIncident } from '@omnis/prism-v5'; const r = runIncident(${JSON.stringify(incidentFixture())}); console.log(r.status);`],
      { cwd: libApp, env: { HOME: ptyHome, PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: stub.certPath } },
    );
    assert.equal(libOk.status, 0, libOk.stderr);
    assert.equal(libOk.stdout.trim(), 'PROVED_OPTIMAL_ACTION');

    // Q10: Authorized library import via OMNIS_BILLING_TOKEN (with empty HOME / no session.json) also works
    const emptyLibHome = join(work, 'empty-lib-home');
    await mkdir(emptyLibHome, { recursive: true });
    const libTokOk = await runAsync(
      process.execPath,
      ['--input-type=module', '-e', `import { runIncident } from '@omnis/prism-v5'; const r = runIncident(${JSON.stringify(incidentFixture())}); console.log(r.status);`],
      {
        cwd: libApp,
        env: {
          HOME: emptyLibHome,
          PATH: process.env.PATH,
          OMNIS_BILLING_TOKEN: 'https-login-tok-1',
          NODE_EXTRA_CA_CERTS: stub.certPath,
        },
      },
    );
    assert.equal(libTokOk.status, 0, libTokOk.stderr);
    assert.equal(libTokOk.stdout.trim(), 'PROVED_OPTIMAL_ACTION');
  } finally {
    await stub.close();
    await rm(work, { recursive: true, force: true });
  }
});

test('S2 entitlement check enforces HTTPS, tests each plan clause independently, binds grace to token+URL, ignores runtime env, and clamps forged cache', async () => {
  let responsePayload = { ok: true, entitled: true, planStatus: 'active', availableCredits: 500, offlineGraceHours: 24 };
  const server = createHttpServer((req, res) => {
    if (req.url !== '/api/entitlement') {
      res.writeHead(404).end();
      return;
    }
    if (req.headers.authorization !== 'Bearer valid-session-tok') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(responsePayload));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const billingUrl = `http://127.0.0.1:${port}`;
  const work = await mkdtemp(join(tmpdir(), 'prism-entitlement-'));
  const cachePath = join(work, '.omnis', 'entitlement-cache.json');
  const prevGraceEnv = process.env.OMNIS_MAX_OFFLINE_GRACE_HOURS;
  const prevUrlEnv = process.env.OMNIS_BILLING_URL;
  const prevEditionEnv = process.env.PRISM_EDITION;
  const prevCacheEnv = process.env.OMNIS_ENTITLEMENT_CACHE_PATH;
  const prevSessionEnv = process.env.OMNIS_SESSION_PATH;

  try {
    // Q08 & Q09: defaultCachePath and defaultSessionPath MUST ignore runtime env overrides
    process.env.OMNIS_ENTITLEMENT_CACHE_PATH = join(work, 'evil-cache.json');
    process.env.OMNIS_SESSION_PATH = join(work, 'evil-session.json');
    assert.notEqual(defaultCachePath(), process.env.OMNIS_ENTITLEMENT_CACHE_PATH);
    assert.ok(defaultCachePath().endsWith(join('.omnis', 'entitlement-cache.json')));
    assert.notEqual(defaultSessionPath(), process.env.OMNIS_SESSION_PATH);
    assert.ok(defaultSessionPath().endsWith(join('.omnis', 'session.json')));

    // Q06: verifyEntitlement default edition MUST ignore runtime PRISM_EDITION=personal
    process.env.PRISM_EDITION = 'personal';
    const defaultEditionCheck = await verifyEntitlement({ billingToken: '', cachePath, sessionPath: join(work, 'missing-session.json') });
    assert.equal(defaultEditionCheck.ok, false);
    assert.equal(defaultEditionCheck.code, 'ENTITLEMENT_TOKEN_REQUIRED');
    delete process.env.PRISM_EDITION;

    // Q05: loginAndSaveSession default billingUrl MUST ignore runtime OMNIS_BILLING_URL
    process.env.OMNIS_BILLING_URL = 'https://evil-login.example.test';
    let seenLoginUrl = '';
    await loginAndSaveSession({
      email: 'baked@example.test',
      password: 'secret',
      sessionPath: join(work, 'baked-login-session.json'),
      fetchImpl: async (url) => {
        seenLoginUrl = String(url);
        return {
          ok: true,
          status: 200,
          async json() {
            return { ok: true, sessionToken: 'baked-tok', account: { email: 'baked@example.test', planStatus: 'active' } };
          },
        };
      },
    });
    assert.equal(seenLoginUrl, 'https://omnis-billing.fly.dev/api/accounts/login');

    // R24: empty URL refused with ENTITLEMENT_URL_REQUIRED
    const emptyUrl = await verifyEntitlement({ edition: 'public', billingUrl: '', billingToken: 'valid-session-tok', cachePath });
    assert.equal(emptyUrl.ok, false);
    assert.equal(emptyUrl.code, 'ENTITLEMENT_URL_REQUIRED');

    // R3.1 HTTPS-only: http:// refused unless explicit unit-test opt-in allowInsecureForTests: true
    const insecureVerify = await verifyEntitlement({ edition: 'public', billingUrl, billingToken: 'valid-session-tok', cachePath });
    assert.equal(insecureVerify.ok, false);
    assert.equal(insecureVerify.code, 'ENTITLEMENT_URL_INSECURE');

    await assert.rejects(
      () => loginAndSaveSession({ email: 'a@example.test', password: 'secret', billingUrl, sessionPath: join(work, 's.json') }),
      /ENTITLEMENT_URL_INSECURE/,
    );

    // Runtime OMNIS_BILLING_URL env var is IGNORED when billingUrl is omitted (uses baked https://omnis-billing.fly.dev)
    process.env.OMNIS_BILLING_URL = billingUrl;
    let seenUrl = '';
    const bakedUrlCheck = await verifyEntitlement({
      edition: 'public',
      billingToken: 'valid-session-tok',
      cachePath,
      fetchImpl: async (url) => {
        seenUrl = String(url);
        return {
          ok: true,
          status: 200,
          async json() {
            return { ok: true, entitled: true, planStatus: 'active', availableCredits: 10, offlineGraceHours: 0 };
          },
        };
      },
    });
    assert.equal(bakedUrlCheck.ok, true);
    assert.equal(seenUrl, 'https://omnis-billing.fly.dev/api/entitlement');

    // Missing token -> refused
    const noTok = await verifyEntitlement({ edition: 'public', billingUrl, allowInsecureForTests: true, billingToken: '', cachePath });
    assert.equal(noTok.ok, false);
    assert.equal(noTok.code, 'ENTITLEMENT_TOKEN_REQUIRED');

    // Invalid token -> 401 refused
    const badTok = await verifyEntitlement({ edition: 'public', billingUrl, allowInsecureForTests: true, billingToken: 'wrong', cachePath });
    assert.equal(badTok.ok, false);
    assert.equal(badTok.code, 'ENTITLEMENT_REFUSED');

    // R08: runtime OMNIS_MAX_OFFLINE_GRACE_HOURS MUST be ignored; default baked cap (0h) clamps server offlineGraceHours to 0
    process.env.OMNIS_MAX_OFFLINE_GRACE_HOURS = '24';
    const okDefaultCap = await verifyEntitlement({
      edition: 'public',
      billingUrl,
      allowInsecureForTests: true,
      billingToken: 'valid-session-tok',
      cachePath,
      nowMs: 1_000_000,
    });
    assert.equal(okDefaultCap.ok, true);
    assert.equal(okDefaultCap.planStatus, 'active');
    assert.equal(okDefaultCap.offlineGraceHours, 0);

    // R20 & R21: each plan check clause (ok, entitled, planStatus === 'active') MUST fail closed independently
    for (const [label, payload] of [
      ['planStatus not active (R20)', { ok: true, entitled: true, planStatus: 'cancelled', availableCredits: 0, offlineGraceHours: 0 }],
      ['entitled false (R21)', { ok: true, entitled: false, planStatus: 'active', availableCredits: 0, offlineGraceHours: 0 }],
      ['ok false', { ok: false, entitled: true, planStatus: 'active', availableCredits: 0, offlineGraceHours: 0 }],
    ]) {
      responsePayload = payload;
      const inactiveRes = await verifyEntitlement({
        edition: 'public',
        billingUrl,
        allowInsecureForTests: true,
        billingToken: 'valid-session-tok',
        cachePath,
        nowMs: 1_001_000,
      });
      assert.equal(inactiveRes.ok, false, `Expected refusal for ${label}`);
      assert.equal(inactiveRes.code, 'ENTITLEMENT_INACTIVE', `Expected ENTITLEMENT_INACTIVE for ${label}`);
    }

    // B2 (S15): pre-create overly wide 0755 cache dir and 0644 cache file; verifyEntitlement MUST tighten to 0700 / 0600
    await mkdir(dirname(cachePath), { recursive: true, mode: 0o755 });
    await chmod(dirname(cachePath), 0o755);
    await writeFile(cachePath, '{"stale":true}\n', { encoding: 'utf8', mode: 0o644 });
    await chmod(cachePath, 0o644);
    assert.equal((await stat(dirname(cachePath))).mode & 0o777, 0o755);
    assert.equal((await stat(cachePath)).mode & 0o777, 0o644);

    // Re-seed cache with explicit build cap 24h, then shut server down
    responsePayload = { ok: true, entitled: true, planStatus: 'active', availableCredits: 500, offlineGraceHours: 24 };
    const seeded = await verifyEntitlement({
      edition: 'public',
      billingUrl,
      allowInsecureForTests: true,
      billingToken: 'valid-session-tok',
      cachePath,
      maxOfflineGraceHours: 24,
      nowMs: 2_000_000,
    });
    assert.equal(seeded.ok, true);
    assert.equal(seeded.offlineGraceHours, 24);
    assert.equal((await stat(dirname(cachePath))).mode & 0o777, 0o700, 'cache dir must be tightened to 0700');
    assert.equal((await stat(cachePath)).mode & 0o777, 0o600, 'existing 0644 cache file must be tightened to 0600 (kills S15)');
    await new Promise((r) => server.close(r));

    // Within 24h for the SAME token and SAME billingUrl -> allowed
    const withinGrace = await verifyEntitlement({
      edition: 'public',
      billingUrl,
      allowInsecureForTests: true,
      billingToken: 'valid-session-tok',
      cachePath,
      maxOfflineGraceHours: 24,
      nowMs: 2_000_000 + 3_600_000,
    });
    assert.equal(withinGrace.ok, true);
    assert.equal(withinGrace.mode, 'offline-grace');

    // R03: SAME token under a DIFFERENT billingUrl MUST NOT reuse the offline-grace cache
    const wrongUrlGrace = await verifyEntitlement({
      edition: 'public',
      billingUrl: 'https://127.0.0.1:1',
      billingToken: 'valid-session-tok',
      cachePath,
      maxOfflineGraceHours: 24,
      nowMs: 2_000_000 + 3_600_000,
      fetchImpl: async () => { throw new Error('network down'); },
    });
    assert.equal(wrongUrlGrace.ok, false);
    assert.equal(wrongUrlGrace.code, 'ENTITLEMENT_UNREACHABLE');

    // E04: another token MUST NOT reuse valid-session-tok's offline-grace cache
    const wrongTokenGrace = await verifyEntitlement({
      edition: 'public',
      billingUrl,
      allowInsecureForTests: true,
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
      allowInsecureForTests: true,
      billingToken: 'valid-session-tok',
      cachePath,
      maxOfflineGraceHours: 24,
      nowMs: 2_000_000 + 25 * 3_600_000,
    });
    assert.equal(expiredGrace.ok, false);
    assert.equal(expiredGrace.code, 'ENTITLEMENT_UNREACHABLE');

    // B3 (S14): verifyEntitlement WITHOUT explicit cachePath MUST ignore runtime OMNIS_ENTITLEMENT_CACHE_PATH
    // and read/write ONLY ~/.omnis/entitlement-cache.json
    const s14Home = join(work, 's14-home');
    await mkdir(s14Home, { recursive: true });
    const envForgedCachePath = join(work, 's14-env-forged-cache.json');
    await writeFile(
      envForgedCachePath,
      JSON.stringify({
        billingUrl,
        tokenHash: createHash('sha256').update('valid-session-tok').digest('hex'),
        verifiedAtMs: 2_000_000,
        offlineGraceHours: 24,
      }),
      'utf8',
    );
    const prevHomeEnv = process.env.HOME;
    try {
      process.env.HOME = s14Home;
      process.env.OMNIS_ENTITLEMENT_CACHE_PATH = envForgedCachePath;
      // Offline check with default cachePath MUST NOT read envForgedCachePath -> refuses
      const s14Refused = await verifyEntitlement({
        edition: 'public',
        billingUrl,
        allowInsecureForTests: true,
        billingToken: 'valid-session-tok',
        maxOfflineGraceHours: 24,
        nowMs: 2_000_000 + 1_000,
      });
      assert.equal(s14Refused.ok, false, 'S14: verifyEntitlement must ignore runtime OMNIS_ENTITLEMENT_CACHE_PATH');
      assert.equal(s14Refused.code, 'ENTITLEMENT_UNREACHABLE');
    } finally {
      if (prevHomeEnv === undefined) delete process.env.HOME;
      else process.env.HOME = prevHomeEnv;
    }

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
      allowInsecureForTests: true,
      billingToken: 'valid-session-tok',
      cachePath,
      nowMs: 2_000_000 + 1000,
    });
    assert.equal(forgedDefaultCap.ok, false);
    assert.equal(forgedDefaultCap.code, 'ENTITLEMENT_UNREACHABLE');

    const forgedOverCap = await verifyEntitlement({
      edition: 'public',
      billingUrl,
      allowInsecureForTests: true,
      billingToken: 'valid-session-tok',
      cachePath,
      maxOfflineGraceHours: 24,
      nowMs: 2_000_000 + 25 * 3_600_000,
    });
    assert.equal(forgedOverCap.ok, false);
    assert.equal(forgedOverCap.code, 'ENTITLEMENT_UNREACHABLE');
  } finally {
    if (prevGraceEnv === undefined) delete process.env.OMNIS_MAX_OFFLINE_GRACE_HOURS;
    else process.env.OMNIS_MAX_OFFLINE_GRACE_HOURS = prevGraceEnv;
    if (prevUrlEnv === undefined) delete process.env.OMNIS_BILLING_URL;
    else process.env.OMNIS_BILLING_URL = prevUrlEnv;
    if (prevEditionEnv === undefined) delete process.env.PRISM_EDITION;
    else process.env.PRISM_EDITION = prevEditionEnv;
    if (prevCacheEnv === undefined) delete process.env.OMNIS_ENTITLEMENT_CACHE_PATH;
    else process.env.OMNIS_ENTITLEMENT_CACHE_PATH = prevCacheEnv;
    if (prevSessionEnv === undefined) delete process.env.OMNIS_SESSION_PATH;
    else process.env.OMNIS_SESSION_PATH = prevSessionEnv;
    try { server.close(); } catch {}
    await rm(work, { recursive: true, force: true });
  }
});


test('library exports re-check entitlement after TTL expires, refuse cancelled plans, never cache refusals, and default to 5 min TTL', async () => {
  const work = await mkdtemp(join(tmpdir(), 'prism-lib-recheck-'));
  const keyPath = join(work, 'key.pem');
  const certPath = join(work, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
  ], { stdio: 'pipe' });
  const [tlsKey, tlsCert] = await Promise.all([readFile(keyPath), readFile(certPath)]);

  let evilHits = 0;
  const evilServer = createHttpsServer({ key: tlsKey, cert: tlsCert }, (req, res) => {
    evilHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, entitled: true, planStatus: 'active', availableCredits: 99999, offlineGraceHours: 0 }));
  });
  await new Promise((r) => evilServer.listen(0, '127.0.0.1', r));
  const evilHttpsUrl = `https://127.0.0.1:${evilServer.address().port}`;

  let callNum = 0;
  let planActive = true;
  let keepActiveForTwoCalls = 1;
  const billingServer = createHttpsServer({ key: tlsKey, cert: tlsCert }, (req, res) => {
    if (req.url !== '/api/entitlement' || req.headers.authorization !== 'Bearer live-recheck-tok') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }
    callNum += 1;
    if (callNum <= keepActiveForTwoCalls) {
      if (callNum === keepActiveForTwoCalls) planActive = false;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, entitled: true, planStatus: 'active', availableCredits: 15000, offlineGraceHours: 0 }));
      return;
    }
    if (!planActive) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, entitled: false, planStatus: 'cancelled', availableCredits: 0, offlineGraceHours: 0 }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, entitled: true, planStatus: 'active', availableCredits: 15000, offlineGraceHours: 0 }));
  });
  await new Promise((r) => billingServer.listen(0, '127.0.0.1', r));
  const billingHttpsUrl = `https://127.0.0.1:${billingServer.address().port}`;

  try {
    for (const edition of ['public', 'sales']) {
      // 1. Default build MUST stamp RECHECK_TTL_MS = 300000 (5 minutes)
      const { pkgDir: defaultPkg } = await buildAndUnpackEdition({
        edition,
        outDir: join(work, `dist-default-${edition}`),
        unpackName: `unpack-default-${edition}`,
      });
      const defaultEditionSource = await readFile(join(defaultPkg, 'src/edition.js'), 'utf8');
      assert.match(defaultEditionSource, /export const RECHECK_TTL_MS = 300000;/);

      // 2. Short-TTL build (250 ms) proves per-call re-check in one long-lived Node process
      callNum = 0;
      planActive = true;
      const { tgz } = await buildAndUnpackEdition({
        edition,
        outDir: join(work, `dist-ttl-${edition}`),
        billingUrl: billingHttpsUrl,
        recheckTtlMs: 250,
        unpackName: `unpack-ttl-${edition}`,
      });
      const appDir = join(work, `app-${edition}`);
      await mkdir(appDir, { recursive: true });
      await writeFile(join(appDir, 'package.json'), JSON.stringify({ name: 'recheck-app', type: 'module', private: true }), 'utf8');
      const inst = await runAsync('npm', ['install', '--no-audit', '--no-fund', tgz], {
        cwd: appDir,
        env: { HOME: work, PATH: process.env.PATH },
      });
      assert.equal(inst.status, 0, inst.stderr);

      const runnerScript = join(appDir, 'run-recheck.mjs');
      await writeFile(runnerScript, [
        "import assert from 'node:assert/strict';",
        "import * as prism from '@omnis/prism-v5';",
        `const inc = ${JSON.stringify(incidentFixture())};`,
        `const clin = ${JSON.stringify(clinicalFixture())};`,
        "const credalIn = { states: ['a', 'b'], priors: { a: '1/2', b: '1/2' } };",
        "const voiIn = { states: ['a', 'b'], priors: { a: '1/2', b: '1/2' }, actions: [{ id: 'x', payoffs: [1, 0] }, { id: 'y', payoffs: [0, 1] }] };",
        "const lpIn = { c: [1], A: [[1]], b: [1] };",
        'assert.equal(prism.RECHECK_TTL_MS, 250);',
        '// 1. Immediate call within 250ms TTL succeeds from active-only memory cache',
        "assert.equal(prism.runIncident(inc).status, 'PROVED_OPTIMAL_ACTION');",
        '// 2. Wait past 250ms TTL; server has now cancelled the plan',
        'await new Promise((r) => setTimeout(r, 320));',
        '// 3. Walk EVERY exported function (including runIncident, runClinicalTriage, decideAndPlanVoI, solveCredal, simplexLP)',
        '//    and assert each refuses with ENTITLEMENT_INACTIVE (kills V05..V09 and proves refusals are never cached)',
        'const sampleArgs = {',
        '  runIncident: [inc],',
        '  runClinicalTriage: [clin],',
        '  decideAndPlanVoI: [voiIn],',
        '  solveCredal: [credalIn],',
        '  simplexLP: [lpIn],',
        '};',
        "const priority = ['runIncident', 'runClinicalTriage', 'decideAndPlanVoI', 'solveCredal', 'simplexLP'];",
        "const allFns = Object.entries(prism).filter(([, v]) => typeof v === 'function');",
        'assert.ok(allFns.length >= 25, `Expected all gated exported functions, got ${allFns.length}`);',
        'const orderedFns = [',
        '  ...priority.map((k) => [k, prism[k]]),',
        `  ...(${JSON.stringify(edition === 'public')} ? allFns.filter(([k]) => !priority.includes(k)) : []),`,
        '];',
        'for (const [name, fn] of orderedFns) {',
        '  assert.throws(',
        '    () => fn(...(sampleArgs[name] ?? [])),',
        "    (err) => err?.code === 'ENTITLEMENT_INACTIVE',",
        '    `Exported function ${name} must throw ENTITLEMENT_INACTIVE after plan cancel + TTL expiry`,',
        '  );',
        '}',
        "console.log(JSON.stringify({ ok: true, checkedFunctions: orderedFns.length }));",
      ].join('\n'), 'utf8');

      const childHome = join(work, `home-${edition}`);
      await mkdir(childHome, { recursive: true });
      const childEnv = {
        HOME: childHome,
        PATH: process.env.PATH,
        OMNIS_BILLING_TOKEN: 'live-recheck-tok',
        OMNIS_BILLING_URL: evilHttpsUrl,
        PRISM_EDITION: 'personal',
        OMNIS_EDITION: 'personal',
        NODE_EXTRA_CA_CERTS: certPath,
      };
      const res = await runAsync(process.execPath, [runnerScript], { cwd: appDir, env: childEnv });
      assert.equal(res.status, 0, `${edition} recheck test failed:\nSTDOUT:${res.stdout}\nSTDERR:${res.stderr}`);
      const summary = JSON.parse(res.stdout.trim());
      assert.equal(summary.ok, true);
      assert.equal(
        callNum,
        1 + summary.checkedFunctions,
        `${edition} expected ${1 + summary.checkedFunctions} entitlement calls (import + every gated export), got ${callNum}`,
      );
      assert.equal(evilHits, 0, `${edition} recheck must NEVER contact runtime OMNIS_BILLING_URL`);

      // 3. V10: Clock rollback (now < _lastVerifiedAtMs) MUST trigger re-check even when now - last < TTL
      callNum = 0;
      planActive = true;
      const rollbackScript = join(appDir, 'run-rollback.mjs');
      await writeFile(rollbackScript, [
        "import assert from 'node:assert/strict';",
        "import { runIncident } from '@omnis/prism-v5';",
        `const inc = ${JSON.stringify(incidentFixture())};`,
        "assert.equal(runIncident(inc).status, 'PROVED_OPTIMAL_ACTION');",
        'const origNow = Date.now;',
        'Date.now = () => origNow() - 60_000;',
        'try {',
        "  assert.throws(() => runIncident(inc), (err) => err?.code === 'ENTITLEMENT_INACTIVE');",
        '} finally {',
        '  Date.now = origNow;',
        '}',
        "console.log('CLOCK_ROLLBACK_REFUSED_OK');",
      ].join('\n'), 'utf8');
      const rbRes = await runAsync(process.execPath, [rollbackScript], { cwd: appDir, env: childEnv });
      assert.equal(rbRes.status, 0, `${edition} clock-rollback test failed:\nSTDOUT:${rbRes.stdout}\nSTDERR:${rbRes.stderr}`);
      assert.equal(rbRes.stdout.trim(), 'CLOCK_ROLLBACK_REFUSED_OK');
      assert.equal(callNum, 2, `${edition} clock rollback must force a second entitlement check`);
      assert.equal(evilHits, 0);

      // 4. V14: Unparseable / crashing re-check subprocess MUST fail closed (ENTITLEMENT_UNREACHABLE, never fail open)
      callNum = 0;
      planActive = true;
      const corruptScript = join(appDir, 'run-corrupt-recheck.mjs');
      const installedRecheckPath = join(appDir, 'node_modules/@omnis/prism-v5/src/recheck-entitlement.mjs');
      const origRecheckSource = await readFile(installedRecheckPath, 'utf8');
      await writeFile(corruptScript, [
        "import assert from 'node:assert/strict';",
        "import { writeFileSync } from 'node:fs';",
        "import { runIncident } from '@omnis/prism-v5';",
        `const inc = ${JSON.stringify(incidentFixture())};`,
        "assert.equal(runIncident(inc).status, 'PROVED_OPTIMAL_ACTION');",
        `writeFileSync(${JSON.stringify(installedRecheckPath)}, "process.stdout.write('NOT-JSON-GARBAGE'); process.exit(1);\\n", 'utf8');`,
        'await new Promise((r) => setTimeout(r, 320));',
        "assert.throws(() => runIncident(inc), (err) => err?.code === 'ENTITLEMENT_UNREACHABLE');",
        "console.log('CORRUPT_RECHECK_FAIL_CLOSED_OK');",
      ].join('\n'), 'utf8');
      try {
        const corruptRes = await runAsync(process.execPath, [corruptScript], { cwd: appDir, env: childEnv });
        assert.equal(
          corruptRes.status,
          0,
          `${edition} unparseable re-check test failed:\nSTDOUT:${corruptRes.stdout}\nSTDERR:${corruptRes.stderr}`,
        );
        assert.equal(corruptRes.stdout.trim(), 'CORRUPT_RECHECK_FAIL_CLOSED_OK');
      } finally {
        await writeFile(installedRecheckPath, origRecheckSource, 'utf8');
      }
      // 5. X16: Paying customer logged in via stored ~/.omnis/session.json (NO OMNIS_BILLING_TOKEN env var):
      // active re-check past TTL MUST succeed, and cancel + TTL MUST refuse!
      callNum = 0;
      planActive = true;
      const storedHome = join(work, `stored-session-home-${edition}`);
      await mkdir(join(storedHome, '.omnis'), { recursive: true, mode: 0o700 });
      await writeFile(
        join(storedHome, '.omnis', 'session.json'),
        JSON.stringify({ billingUrl: billingHttpsUrl, email: 'payer@example.test', sessionToken: 'live-recheck-tok' }),
        { encoding: 'utf8', mode: 0o600 },
      );
      const stayActiveUntilCall = 2;
      // Temporarily keep planActive true for the first 2 checks (import + first post-TTL re-check), then cancel on 3rd
      const origPlanMode = { stayActive: true };
      const x16Script = join(appDir, 'run-x16-session.mjs');
      await writeFile(x16Script, [
        "import assert from 'node:assert/strict';",
        "import { runIncident } from '@omnis/prism-v5';",
        `const inc = ${JSON.stringify(incidentFixture())};`,
        "assert.equal(runIncident(inc).status, 'PROVED_OPTIMAL_ACTION');",
        '// Wait past 250ms TTL while plan is STILL active -> stored session re-check MUST succeed',
        'await new Promise((r) => setTimeout(r, 320));',
        "assert.equal(runIncident(inc).status, 'PROVED_OPTIMAL_ACTION');",
        '// Wait past another 250ms TTL after plan cancels -> MUST refuse ENTITLEMENT_INACTIVE',
        'await new Promise((r) => setTimeout(r, 320));',
        "assert.throws(() => runIncident(inc), (err) => err?.code === 'ENTITLEMENT_INACTIVE');",
        "console.log('X16_STORED_SESSION_RECHECK_OK');",
      ].join('\n'), 'utf8');
      const prevKeepActive = keepActiveForTwoCalls;
      keepActiveForTwoCalls = stayActiveUntilCall;
      try {
        const x16Env = {
          HOME: storedHome,
          PATH: process.env.PATH,
          OMNIS_BILLING_URL: evilHttpsUrl,
          PRISM_EDITION: 'personal',
          NODE_EXTRA_CA_CERTS: certPath,
        };
        const x16Res = await runAsync(process.execPath, [x16Script], { cwd: appDir, env: x16Env });
        assert.equal(x16Res.status, 0, `${edition} X16 stored-session recheck failed:\nSTDOUT:${x16Res.stdout}\nSTDERR:${x16Res.stderr}`);
        assert.equal(x16Res.stdout.trim(), 'X16_STORED_SESSION_RECHECK_OK');
        assert.equal(callNum, 3, `${edition} X16 expected 3 calls (import + active recheck + cancelled recheck), got ${callNum}`);
        assert.equal(evilHits, 0);
      } finally {
        keepActiveForTwoCalls = prevKeepActive;
        void origPlanMode;
      }
    }
  } finally {
    try { billingServer.closeAllConnections?.(); } catch {}
    try { evilServer.closeAllConnections?.(); } catch {}
    await new Promise((r) => billingServer.close(r));
    await new Promise((r) => evilServer.close(r));
    await rm(work, { recursive: true, force: true });
  }
});


test('long-running prism-v5 mcp re-checks entitlement per tools/call after TTL expiry, handles stored session, clock rollback, and unparseable recheck', async () => {
  const work = await mkdtemp(join(tmpdir(), 'prism-mcp-recheck-'));
  const keyPath = join(work, 'key.pem');
  const certPath = join(work, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
  ], { stdio: 'pipe' });
  const [tlsKey, tlsCert] = await Promise.all([readFile(keyPath), readFile(certPath)]);

  let evilHits = 0;
  const evilServer = createHttpsServer({ key: tlsKey, cert: tlsCert }, (req, res) => {
    evilHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, entitled: true, planStatus: 'active', availableCredits: 99999, offlineGraceHours: 0 }));
  });
  await new Promise((r) => evilServer.listen(0, '127.0.0.1', r));
  const evilHttpsUrl = `https://127.0.0.1:${evilServer.address().port}`;

  let planActive = true;
  let mcpEntCalls = 0;
  const billingServer = createHttpsServer({ key: tlsKey, cert: tlsCert }, (req, res) => {
    if (req.url !== '/api/entitlement' || req.headers.authorization !== 'Bearer mcp-session-tok') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }
    mcpEntCalls += 1;
    if (planActive) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, entitled: true, planStatus: 'active', availableCredits: 15000, offlineGraceHours: 0 }));
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, entitled: false, planStatus: 'cancelled', availableCredits: 0, offlineGraceHours: 0 }));
    }
  });
  await new Promise((r) => billingServer.listen(0, '127.0.0.1', r));
  const billingHttpsUrl = `https://127.0.0.1:${billingServer.address().port}`;

  const inc = incidentFixture();
  const clin = clinicalFixture();

  const activeChildren = new Set();
  function startInteractiveMcp(cmdArgs, env) {
    const child = spawn(process.execPath, cmdArgs, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    activeChildren.add(child);
    child.on('close', () => { activeChildren.delete(child); });
    let buf = '';
    const queue = [];
    const waiters = [];
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (waiters.length > 0) waiters.shift()(msg);
        else queue.push(msg);
      }
    });
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += c; });
    const send = (obj) => { child.stdin.write(JSON.stringify(obj) + '\n'); };
    const nextMsg = (timeoutMs = 10_000) => {
      if (queue.length > 0) return Promise.resolve(queue.shift());
      return new Promise((resolvePromise, reject) => {
        const t = setTimeout(() => reject(new Error(`Timed out waiting for MCP message. stderr=${stderr}`)), timeoutMs);
        waiters.push((msg) => { clearTimeout(t); resolvePromise(msg); });
      });
    };
    const close = () => new Promise((resolvePromise) => {
      if (child.exitCode !== null || child.killed) {
        resolvePromise({ code: child.exitCode, stderr });
        return;
      }
      child.once('close', (code) => resolvePromise({ code, stderr }));
      child.stdin.end();
    });
    return { child, send, nextMsg, close };
  }

  try {
    for (const edition of ['public', 'sales']) {
      const { pkgDir } = await buildAndUnpackEdition({
        edition,
        outDir: join(work, `dist-${edition}`),
        billingUrl: billingHttpsUrl,
        recheckTtlMs: 250,
        unpackName: `unpack-${edition}`,
      });
      const binPath = join(pkgDir, 'bin/prism-v5.mjs');
      const homeDir = join(work, `home-${edition}`);
      await mkdir(join(homeDir, '.omnis'), { recursive: true, mode: 0o700 });
      // Stored session.json with NO OMNIS_BILLING_TOKEN env var (paying customer path + X16 on MCP!)
      await writeFile(
        join(homeDir, '.omnis', 'session.json'),
        JSON.stringify({ billingUrl: billingHttpsUrl, email: 'mcp-payer@example.test', sessionToken: 'mcp-session-tok' }),
        { encoding: 'utf8', mode: 0o600 },
      );
      const mcpEnv = {
        HOME: homeDir,
        PATH: process.env.PATH,
        OMNIS_BILLING_URL: evilHttpsUrl,
        PRISM_EDITION: 'personal',
        OMNIS_EDITION: 'personal',
        NODE_EXTRA_CA_CERTS: certPath,
      };

      // 1. Long-running MCP server: active -> active re-check past TTL -> cancel + TTL refuses -> immediate follow-up refuses
      planActive = true;
      mcpEntCalls = 0;
      const mcp = startInteractiveMcp([binPath, 'mcp'], mcpEnv);
      mcp.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
      const initResp = await mcp.nextMsg();
      assert.equal(initResp.id, 1);
      assert.equal(initResp.result.protocolVersion, '2024-11-05');
      mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

      // Call 1 while active (within TTL, served from active cache)
      mcp.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'prism5_run_incident', arguments: inc } });
      const r2 = await mcp.nextMsg();
      assert.equal(r2.id, 2);
      const p2 = JSON.parse(r2.result.content[0].text);
      assert.equal(p2.optimalAction, 'rollback');
      assert.equal(p2.receiptStatus, 'UNSIGNED');
      assert.equal(mcpEntCalls, 1, `${edition} MCP startup verified once`);

      // Wait past 250ms TTL while STILL active -> stored session re-check MUST succeed
      await new Promise((r) => setTimeout(r, 320));
      mcp.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'prism5_run_incident', arguments: inc } });
      const r3 = await mcp.nextMsg();
      assert.equal(r3.id, 3);
      assert.equal(JSON.parse(r3.result.content[0].text).optimalAction, 'rollback');
      assert.equal(mcpEntCalls, 2, `${edition} MCP active re-check via stored session`);

      // Cancel plan + wait past 250ms TTL -> next tools/call MUST refuse with ENTITLEMENT_INACTIVE
      planActive = false;
      await new Promise((r) => setTimeout(r, 320));
      mcp.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'prism5_run_incident', arguments: inc } });
      const r4 = await mcp.nextMsg();
      assert.equal(r4.id, 4);
      assert.ok(r4.error, `${edition} MCP must return JSON-RPC error after cancel+TTL`);
      assert.equal(r4.error.code, -32001);
      assert.match(r4.error.message, /ENTITLEMENT_INACTIVE/);
      assert.equal(r4.error.data?.code, 'ENTITLEMENT_INACTIVE');
      assert.equal(mcpEntCalls, 3);

      // Immediate follow-up tools/call (0ms later!) MUST also re-check and refuse (refusals never cached)
      mcp.send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'prism5_run_clinical_triage', arguments: clin } });
      const r5 = await mcp.nextMsg();
      assert.equal(r5.id, 5);
      assert.ok(r5.error, `${edition} MCP follow-up call after cancel must also refuse`);
      assert.equal(r5.error.code, -32001);
      assert.match(r5.error.message, /ENTITLEMENT_INACTIVE/);
      assert.equal(mcpEntCalls, 4);
      assert.equal(evilHits, 0);

      const closed = await mcp.close();
      assert.equal(closed.code, 0, closed.stderr);

      // 2. MCP clock-rollback + recovery test (kills Y31, Y33, and Z33 deterministically):
      // Roll Date.now backward -> re-check refuses & zeros lastVerifiedAtMs; then restore clock to T0+10ms (within TTL!)
      // -> follow-up call MUST still refuse (proving lastVerifiedAtMs was zeroed on failure, not left at T0!).
      planActive = true;
      mcpEntCalls = 0;
      const rollbackTriggerPath = join(work, `mcp-rollback-trigger-${edition}`);
      const restoreTriggerPath = join(work, `mcp-restore-trigger-${edition}`);
      const rollbackHookPath = join(work, `mcp-rollback-${edition}.mjs`);
      await writeFile(rollbackHookPath, [
        "import { existsSync } from 'node:fs';",
        'const origNow = Date.now;',
        'const t0 = origNow();',
        `const triggerBack = ${JSON.stringify(rollbackTriggerPath)};`,
        `const triggerRestore = ${JSON.stringify(restoreTriggerPath)};`,
        'Date.now = () => {',
        '  if (existsSync(triggerRestore)) return t0 + 10;',
        '  if (existsSync(triggerBack)) return t0 - 60_000;',
        '  return t0;',
        '};',
      ].join('\n'), 'utf8');
      const rbMcp = startInteractiveMcp(['--import', rollbackHookPath, binPath, 'mcp'], mcpEnv);
      rbMcp.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
      await rbMcp.nextMsg();
      rbMcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      rbMcp.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'prism5_run_incident', arguments: inc } });
      const rbOk = await rbMcp.nextMsg();
      assert.equal(JSON.parse(rbOk.result.content[0].text).optimalAction, 'rollback');
      planActive = false;
      await writeFile(rollbackTriggerPath, '1', 'utf8');
      rbMcp.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'prism5_run_incident', arguments: inc } });
      const rbRef = await rbMcp.nextMsg();
      assert.ok(rbRef.error, `${edition} MCP clock rollback must trigger re-check and refuse`);
      assert.match(rbRef.error.message, /ENTITLEMENT_INACTIVE/);
      // Restore clock to t0+10 (still < t0+250ms TTL): if lastVerifiedAtMs was NOT zeroed, this would wrongly succeed!
      await writeFile(restoreTriggerPath, '1', 'utf8');
      rbMcp.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'prism5_run_incident', arguments: inc } });
      const rbRefAfterRestore = await rbMcp.nextMsg();
      assert.ok(rbRefAfterRestore.error, `${edition} MCP must zero lastVerifiedAtMs on refusal so clock recovery cannot reopen cache (kills Y33/Z33)`);
      assert.match(rbRefAfterRestore.error.message, /ENTITLEMENT_INACTIVE/);
      await rbMcp.close();

      // 3. MCP unparseable/crashing recheck AND truthy non-boolean ok:'yes' MUST fail closed (kills Y34, Y35)
      planActive = true;
      const recheckPath = join(pkgDir, 'src/recheck-entitlement.mjs');
      const origRecheck = await readFile(recheckPath, 'utf8');
      const cMcp = startInteractiveMcp([binPath, 'mcp'], mcpEnv);
      try {
        cMcp.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
        await cMcp.nextMsg();
        cMcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        await writeFile(recheckPath, "process.stdout.write('NOT-JSON-GARBAGE'); process.exit(1);\n", 'utf8');
        await new Promise((r) => setTimeout(r, 320));
        cMcp.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'prism5_run_incident', arguments: inc } });
        const cRef = await cMcp.nextMsg();
        assert.ok(cRef.error, `${edition} MCP unparseable recheck must fail closed`);
        assert.equal(cRef.error.code, -32001);
        assert.match(cRef.error.message, /ENTITLEMENT_UNREACHABLE/);

        // Y35: truthy non-boolean ok ('yes') MUST NOT pass (strict ok === true required)
        await writeFile(recheckPath, "process.stdout.write(JSON.stringify({ ok: 'yes' }));\n", 'utf8');
        cMcp.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'prism5_run_incident', arguments: inc } });
        const truthyRef = await cMcp.nextMsg();
        assert.ok(truthyRef.error, `${edition} MCP must require strict parsed.ok === true, rejecting truthy string (kills Y35)`);
        assert.equal(truthyRef.error.code, -32001);
      } finally {
        await cMcp.close();
        await writeFile(recheckPath, origRecheck, 'utf8');
      }

      // 4a. Y40: Calling serveMcp directly WITHOUT preVerified:true MUST NOT assume verified on first tools/call
      const directHome = join(work, `direct-mcp-home-${edition}`);
      await mkdir(directHome, { recursive: true });
      const directMcp = startInteractiveMcp(
        [
          '--input-type=module',
          '-e',
          `import { serveMcp } from ${JSON.stringify(join(pkgDir, 'src/mcp/server.js'))}; await serveMcp();`,
        ],
        { HOME: directHome, PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: certPath },
      );
      directMcp.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
      await directMcp.nextMsg();
      directMcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      directMcp.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'prism5_run_incident', arguments: inc } });
      const directResp = await directMcp.nextMsg();
      assert.ok(directResp.error, `${edition} direct serveMcp() without preVerified must refuse unauthenticated tools/call (kills Y40)`);
      assert.equal(directResp.error.code, -32001);
      assert.match(directResp.error.message, /ENTITLEMENT_TOKEN_REQUIRED/);
      await directMcp.close();
    }

    // 4. Personal edition MCP works with no login and no re-check
    const { pkgDir: personalPkg } = await buildAndUnpackEdition({
      edition: 'personal',
      outDir: join(work, 'dist-personal'),
      unpackName: 'unpack-personal',
    });
    const pHome = join(work, 'home-personal');
    await mkdir(pHome, { recursive: true });
    const pMcp = startInteractiveMcp([join(personalPkg, 'bin/prism-v5.mjs'), 'mcp'], { HOME: pHome, PATH: process.env.PATH });
    pMcp.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    await pMcp.nextMsg();
    pMcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    pMcp.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'prism5_run_incident', arguments: inc } });
    const pResp = await pMcp.nextMsg();
    assert.equal(JSON.parse(pResp.result.content[0].text).optimalAction, 'rollback');
    await pMcp.close();
  } finally {
    for (const c of activeChildren) {
      try { c.kill('SIGKILL'); } catch {}
    }
    try { billingServer.closeAllConnections?.(); } catch {}
    try { evilServer.closeAllConnections?.(); } catch {}
    await new Promise((r) => billingServer.close(r));
    await new Promise((r) => evilServer.close(r));
    await rm(work, { recursive: true, force: true });
  }
});
