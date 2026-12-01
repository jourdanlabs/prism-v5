import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { scanDirectory } from '../scripts/edition-scan.mjs';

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

    // Every critical forbidden token must fail the scan
    for (const sample of [
      'Bulma built this',
      'Hello Captain',
      'Pan persona',
      'Houston dusk',
      'Ohhyuk track',
      '/Users/sokpyeon/projects/foo',
      'chamber-soul-vault',
      'pan-cc',
      'Core-Mark',
      'TAMS',
      'PINLINE',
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

      // Runtime PRISM_EDITION=personal MUST NOT alter baked build-time edition
      const out = execFileSync(process.execPath, [join(pkgDir, 'bin/prism-v5.mjs'), '--edition'], {
        encoding: 'utf8',
        env: { ...process.env, PRISM_EDITION: 'personal' },
      });
      const parsed = JSON.parse(out);
      assert.equal(parsed.edition, edition);
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
