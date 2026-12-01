#!/usr/bin/env node
/**
 * Build-time edition packager for @omnis/prism-v5.
 * Stamps a read-only build-time edition manifest (personal | public | sales) inside a staged
 * directory, packs a clean installable npm tarball into dist/, and enforces edition-scan.mjs
 * on public and sales tarballs before emitting the artifact.
 */
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanDirectory } from './edition-scan.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EDITION_LABELS = Object.freeze({
  personal: 'OMNIS PRISM v5 (Personal)',
  public: 'OMNIS PRISM v5 (Public)',
  sales: 'OMNIS PRISM v5 (Forseti Sales Team)',
});

function parseArgs(argv) {
  let edition = '';
  let outDir = join(ROOT, 'dist');
  let billingUrl = (process.env.OMNIS_BILLING_URL_BUILD || 'https://omnis-billing.fly.dev').trim().replace(/\/+$/, '');
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--edition') {
      edition = String(argv[++i] ?? '').trim().toLowerCase();
    } else if (argv[i] === '--out-dir') {
      outDir = resolve(String(argv[++i] ?? ''));
    } else if (argv[i] === '--billing-url') {
      billingUrl = String(argv[++i] ?? '').trim().replace(/\/+$/, '');
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  if (!Object.hasOwn(EDITION_LABELS, edition)) {
    throw new Error(`Refused: invalid edition "${edition}". Expected one of: personal, public, sales.`);
  }
  if ((edition === 'public' || edition === 'sales') && !billingUrl) {
    throw new Error('Refused: public and sales builds require a non-empty billing URL.');
  }
  return { edition, outDir, billingUrl };
}

async function main() {
  const { edition, outDir, billingUrl } = parseArgs(process.argv.slice(2));
  const stageRoot = await mkdtemp(join(tmpdir(), `prism-v5-build-${edition}-`));
  const stagePkg = join(stageRoot, 'pkg');
  const unpackDir = join(stageRoot, 'verify');

  try {
    await mkdir(stagePkg, { recursive: true });
    for (const rel of ['package.json', 'LICENSE', 'NOTICE', 'README.md', '.env.example', 'bin', 'src']) {
      await cp(join(ROOT, rel), join(stagePkg, rel), { recursive: true });
    }
    await mkdir(join(stagePkg, 'test'), { recursive: true });
    for (const rel of ['test/fixtures.mjs', 'test/killshot-bench.mjs']) {
      await cp(join(ROOT, rel), join(stagePkg, rel));
    }

    const editionJs = [
      '// Build-time edition manifest (stamped by scripts/build-edition.mjs; never read from runtime env).',
      "export const ALLOWED_EDITIONS = Object.freeze(['personal', 'public', 'sales']);",
      '',
      `export const EDITION = ${JSON.stringify(edition)};`,
      `export const EDITION_LABEL = ${JSON.stringify(EDITION_LABELS[edition])};`,
      "export const PRODUCT_VERSION = '5.0.0';",
      `export const BILLING_URL = ${JSON.stringify(edition === 'personal' ? '' : billingUrl)};`,
      '',
    ].join('\n');
    await writeFile(join(stagePkg, 'src/edition.js'), editionJs, 'utf8');

    const packedName = execFileSync('npm', ['pack', '--silent'], {
      cwd: stagePkg,
      encoding: 'utf8',
    }).trim().split('\n').pop();
    const rawTgz = join(stagePkg, packedName);

    // Unpack tarball and verify edition hygiene before publishing to dist/
    await mkdir(unpackDir, { recursive: true });
    execFileSync('tar', ['-xzf', rawTgz, '-C', unpackDir]);
    const unpackedPkg = join(unpackDir, 'package');

    if (edition === 'public' || edition === 'sales') {
      const scan = await scanDirectory(unpackedPkg, { requireLicense: true });
      if (!scan.ok) {
        throw new Error(
          `Refused: edition scan failed for ${edition} artifact:\n${scan.findings.map((f) => `  - ${f}`).join('\n')}`
        );
      }
      console.log(`EDITION_SCAN[${edition}]=CLEAN (${scan.filesScanned} files, 0 hits)`);
    }

    await mkdir(outDir, { recursive: true });
    const finalName = `omnis-prism-v5-5.0.0-${edition}.tgz`;
    const finalPath = join(outDir, finalName);
    await rm(finalPath, { force: true });
    await rename(rawTgz, finalPath);
    console.log(`BUILT_TARBALL=${finalPath}`);
  } finally {
    await rm(stageRoot, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
