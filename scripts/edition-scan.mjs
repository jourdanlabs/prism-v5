#!/usr/bin/env node
/**
 * Edition artifact hygiene scanner for PRISM v5 public & sales builds.
 * Fails non-zero on ANY forbidden personal, chamber, host-path, or client token,
 * or if BUSL 1.1 LICENSE / NOTICE are missing from the built artifact.
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';

export const FORBIDDEN_PATTERNS = Object.freeze([
  { name: 'Bulma', regex: /\bBulma\b/i },
  { name: 'Captain', regex: /\bCaptain\b/i },
  { name: 'Pan (persona)', regex: /\bPan\b/ },
  { name: 'Houston', regex: /\bHouston\b/i },
  { name: 'Ohhyuk', regex: /\bOhhyuk\b/i },
  { name: 'Khruangbin', regex: /\bKhruangbin\b/i },
  { name: 'Sade', regex: /\bSade\b/ },
  { name: 'MF DOOM', regex: /\bMF\s+DOOM\b/i },
  { name: 'Daft Punk', regex: /\bDaft\s+Punk\b/i },
  { name: 'sokpyeon', regex: /sokpyeon/i },
  { name: '/Users/ path', regex: /\/Users\// },
  { name: 'chamber-soul-vault', regex: /chamber-soul-vault/i },
  { name: 'pan-cc', regex: /\bpan-cc\b/i },
  { name: 'TAMS', regex: /\bTAMS\b/ },
  { name: 'PINLINE', regex: /\bPINLINE\b/ },
  { name: 'Core-Mark', regex: /Core-?Mark/i },
  { name: 'Caulifla', regex: /\bCaulifla\b/i },
  { name: 'Toph', regex: /\bToph\b/i },
  { name: 'caduceus', regex: /\bcaduceus\b/i },
  { name: 'lelandsequel', regex: /lelandsequel/i },
  { name: 'jourdanlabs', regex: /jourdanlabs/i },
  { name: 'Leland', regex: /\bLeland\b/i },
  { name: 'Jourdan', regex: /\bJourdan\b/i },
  { name: 'PannyWanny', regex: /PannyWanny/i },
  { name: 'OMNIS-Brain', regex: /OMNIS-Brain/i },
  { name: 'omnis-desktop', regex: /omnis-desktop/i },
  { name: 'KOS-MOS', regex: /KOS-MOS/i },
  { name: 'Marron', regex: /\bMarron\b/i },
  { name: 'Coltanius', regex: /Coltanius/i },
  { name: 'Shabbat', regex: /\bShabbat\b/i },
  { name: 'Chief of staff', regex: /Chief of staff/i },
]);

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist']);

async function walkFiles(dir, out = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

export async function scanDirectory(rootDir, { requireLicense = true } = {}) {
  const findings = [];
  if (requireLicense) {
    for (const reqFile of ['LICENSE', 'NOTICE']) {
      try {
        const s = await stat(join(rootDir, reqFile));
        if (!s.isFile() || s.size === 0) findings.push(`${reqFile}: missing or empty`);
      } catch {
        findings.push(`${reqFile}: missing`);
      }
    }
    try {
      const lic = await readFile(join(rootDir, 'LICENSE'), 'utf8');
      if (!lic.includes('Business Source License 1.1') || !lic.includes('Forseti Research')) {
        findings.push('LICENSE: must be Business Source License 1.1 with Licensor Forseti Research');
      }
    } catch {
      // Already recorded above
    }
  }

  const files = await walkFiles(rootDir);
  for (const file of files) {
    const rel = relative(rootDir, file);
    if (rel === 'scripts/edition-scan.mjs') continue;
    const buf = await readFile(file);
    const text = buf.toString('utf8');
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      for (const pat of FORBIDDEN_PATTERNS) {
        if (pat.regex.test(lines[i])) {
          findings.push(`${rel}:${i + 1}: forbidden token [${pat.name}]`);
        }
      }
    }
  }
  return { ok: findings.length === 0, filesScanned: files.length, findings };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const target = process.argv[2];
  if (!target) {
    console.error('Usage: node scripts/edition-scan.mjs <artifact-dir>');
    process.exit(2);
  }
  const res = await scanDirectory(target);
  if (!res.ok) {
    console.error(`EDITION_SCAN=FAIL (${res.findings.length} finding(s) across ${res.filesScanned} files)`);
    for (const f of res.findings) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log(`EDITION_SCAN=CLEAN (${res.filesScanned} files scanned, 0 hits)`);
}
