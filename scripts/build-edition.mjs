#!/usr/bin/env node
/**
 * Build-time edition packager for @omnis/prism-v5.
 * Stamps a read-only build-time edition manifest (personal | public | sales) inside a staged
 * directory, packs a clean installable npm tarball into dist/, and enforces edition-scan.mjs
 * on public and sales tarballs before emitting the artifact.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanDirectory } from './edition-scan.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_BILLING_URL = 'https://omnis-billing.fly.dev';
const EDITION_LABELS = Object.freeze({
  personal: 'OMNIS PRISM v5 (Personal)',
  public: 'OMNIS PRISM v5 (Public)',
  sales: 'OMNIS PRISM v5 (Forseti Sales Team)',
});

function readBillingUrlFile(explicitFile) {
  const candidates = explicitFile
    ? [resolve(explicitFile)]
    : [
        ...(process.env.OMNIS_BILLING_URL_FILE ? [resolve(process.env.OMNIS_BILLING_URL_FILE)] : []),
        resolve(ROOT, '..', 'OMNIS-Suite', 'BILLING_URL.txt'),
        join(homedir(), 'projects', 'OMNIS-Suite', 'BILLING_URL.txt'),
      ];
  for (const candidate of candidates) {
    try {
      const value = readFileSync(candidate, 'utf8').trim().replace(/\/+$/, '');
      if (value) return value;
    } catch {
      // Try next candidate
    }
  }
  return '';
}

function parseMaxGraceHours(raw) {
  if (raw == null || String(raw).trim() === '') return 0;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0) {
    throw new Error(`Refused: invalid max offline grace hours "${raw}". Expected a non-negative integer.`);
  }
  return num;
}

function parseArgs(argv) {
  let edition = '';
  let outDir = join(ROOT, 'dist');
  let explicitBillingUrl = null;
  let explicitBillingUrlFile = '';
  let maxOfflineGraceHoursRaw = process.env.OMNIS_MAX_OFFLINE_GRACE_HOURS_BUILD ?? '';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--edition') {
      edition = String(argv[++i] ?? '').trim().toLowerCase();
    } else if (argv[i] === '--out-dir') {
      outDir = resolve(String(argv[++i] ?? ''));
    } else if (argv[i] === '--billing-url') {
      explicitBillingUrl = String(argv[++i] ?? '').trim().replace(/\/+$/, '');
    } else if (argv[i] === '--billing-url-file') {
      explicitBillingUrlFile = String(argv[++i] ?? '').trim();
    } else if (argv[i] === '--max-offline-grace-hours') {
      maxOfflineGraceHoursRaw = String(argv[++i] ?? '').trim();
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  if (!Object.hasOwn(EDITION_LABELS, edition)) {
    throw new Error(`Refused: invalid edition "${edition}". Expected one of: personal, public, sales.`);
  }
  const envBillingUrl = (process.env.OMNIS_BILLING_URL_BUILD ?? '').trim().replace(/\/+$/, '');
  const billingUrl = explicitBillingUrl !== null
    ? explicitBillingUrl
    : (envBillingUrl || readBillingUrlFile(explicitBillingUrlFile) || DEFAULT_BILLING_URL);
  const maxOfflineGraceHours = parseMaxGraceHours(maxOfflineGraceHoursRaw);
  if ((edition === 'public' || edition === 'sales') && !billingUrl) {
    throw new Error('Refused: public and sales builds require a non-empty billing URL.');
  }
  if ((edition === 'public' || edition === 'sales') && !billingUrl.startsWith('https://')) {
    throw new Error(`Refused: public and sales builds require an https:// billing URL (got "${billingUrl}").`);
  }
  return { edition, outDir, billingUrl, maxOfflineGraceHours };
}

async function main() {
  const { edition, outDir, billingUrl, maxOfflineGraceHours } = parseArgs(process.argv.slice(2));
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
      `export const MAX_OFFLINE_GRACE_HOURS = ${maxOfflineGraceHours};`,
      '',
    ].join('\n');
    await writeFile(join(stagePkg, 'src/edition.js'), editionJs, 'utf8');

    // R3.1: In public and sales builds, close the unauthenticated library export side door:
    // 1. Restrict package.json "exports" to "." only (no direct ./core/* or ./packs/* bypasses).
    // 2. Enforce always-on S2 entitlement before src/index.js yields any exported functions.
    if (edition === 'public' || edition === 'sales') {
      const pkgJsonPath = join(stagePkg, 'package.json');
      const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
      pkgJson.exports = { '.': './src/index.js' };
      await writeFile(pkgJsonPath, JSON.stringify(pkgJson, null, 2) + '\n', 'utf8');

      const gatedIndexJs = [
        "import { BILLING_URL, EDITION } from './edition.js';",
        "import { verifyEntitlement } from './entitlement.js';",
        '',
        'const entitlement = await verifyEntitlement({',
        '  edition: EDITION,',
        '  billingUrl: BILLING_URL,',
        "  billingToken: process.env.OMNIS_BILLING_TOKEN ?? '',",
        '});',
        'if (!entitlement.ok) {',
        '  const err = new Error(`${entitlement.code}: ${entitlement.message}`);',
        '  err.code = entitlement.code;',
        '  throw err;',
        '}',
        '',
        "export { EDITION, EDITION_LABEL, PRODUCT_VERSION, ALLOWED_EDITIONS } from './edition.js';",
        "export * from './core/rational.js';",
        "export { simplexLP } from './core/simplex-lp.js';",
        "export { buildCredal, describeBelief, frechet, posteriorBounds, solveCredal, validateDag } from './core/credal-dag.js';",
        "export { decideDominance } from './core/dominance.js';",
        "export { decideAndPlanVoI, planVoI } from './core/voi.js';",
        "export { canonicalJson, createReceipt, verifyReceipt } from './core/receipt.js';",
        "export { runIncident, INCIDENT_PROBES } from './packs/incident.js';",
        "export { runClinicalTriage } from './packs/clinical-bayes.js';",
        '',
      ].join('\n');
      await writeFile(join(stagePkg, 'src/index.js'), gatedIndexJs, 'utf8');
    }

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
