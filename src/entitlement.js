import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  BILLING_URL as BAKED_BILLING_URL,
  EDITION as BAKED_EDITION,
  MAX_OFFLINE_GRACE_HOURS as BAKED_MAX_OFFLINE_GRACE_HOURS,
} from './edition.js';

function clampNonNegativeInt(raw) {
  return Number.isFinite(Number(raw)) ? Math.max(0, Math.floor(Number(raw))) : 0;
}

function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function normalizeUrl(raw) {
  return String(raw ?? '').trim().replace(/\/+$/, '');
}

export function defaultSessionPath() {
  const home = process.env.HOME || homedir();
  return join(home, '.omnis', 'session.json');
}

export function defaultCachePath() {
  const home = process.env.HOME || homedir();
  return join(home, '.omnis', 'entitlement-cache.json');
}

export async function loadStoredSessionToken(sessionPath = defaultSessionPath()) {
  try {
    const data = JSON.parse(await readFile(sessionPath, 'utf8'));
    const tok = String(data?.sessionToken ?? '').trim();
    return tok || '';
  } catch {
    return '';
  }
}

export async function loginAndSaveSession({
  email,
  password,
  billingUrl = BAKED_BILLING_URL,
  allowInsecureForTests = false,
  sessionPath = defaultSessionPath(),
  fetchImpl = globalThis.fetch,
  timeoutMs = 10_000,
} = {}) {
  const baseUrl = normalizeUrl(billingUrl);
  if (!baseUrl) {
    throw new Error('ENTITLEMENT_URL_REQUIRED: Billing URL is missing.');
  }
  if (!allowInsecureForTests && !baseUrl.startsWith('https://')) {
    throw new Error('ENTITLEMENT_URL_INSECURE: Billing URL must use https://.');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetchImpl(`${baseUrl}/api/accounts/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ email, password }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok || !body?.sessionToken) {
      throw new Error(body?.error ?? `Login failed (HTTP ${resp.status}).`);
    }
    const sessionDir = dirname(sessionPath);
    await mkdir(sessionDir, { recursive: true, mode: 0o700 });
    await chmod(sessionDir, 0o700).catch(() => {});
    await writeFile(
      sessionPath,
      JSON.stringify({
        billingUrl: baseUrl,
        email: body.account?.email ?? email,
        sessionToken: body.sessionToken,
        expiresAt: body.expiresAt ?? null,
      }, null, 2),
      { encoding: 'utf8', mode: 0o600 },
    );
    await chmod(sessionPath, 0o600).catch(() => {});
    return body;
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

/**
 * Verifies active OMNIS paid entitlement against `omnis-billing` (`GET /api/entitlement`).
 *
 * Always-on rules (R3/R3.1 S2):
 * - In `personal` edition, entitlement check is exempt.
 * - In `public` and `sales` editions, the plan check is ALWAYS ON. No env var disables or redirects it.
 * - Uses ONLY build-time stamped `BILLING_URL` (`https://omnis-billing.fly.dev` by default) and enforces
 *   `https://` (never reads runtime `OMNIS_BILLING_URL`, never allows plain `http://` outside unit tests).
 * - Missing bearer token -> REFUSED (`ENTITLEMENT_TOKEN_REQUIRED`)
 * - Non-200 / `ok !== true` / `entitled !== true` / `planStatus !== 'active'` -> REFUSED & cache cleared
 * - Network failure -> allowed ONLY within build-capped `offlineGraceHours` for the same token+URL;
 *   otherwise REFUSED (`ENTITLEMENT_UNREACHABLE`).
 */
export async function verifyEntitlement({
  edition = BAKED_EDITION,
  billingUrl = BAKED_BILLING_URL,
  allowInsecureForTests = false,
  billingToken = process.env.OMNIS_BILLING_TOKEN ?? '',
  sessionPath = defaultSessionPath(),
  fetchImpl = globalThis.fetch,
  cachePath = defaultCachePath(),
  maxOfflineGraceHours = BAKED_MAX_OFFLINE_GRACE_HOURS,
  timeoutMs = 5000,
  nowMs = Date.now(),
} = {}) {
  const normalizedEdition = String(edition).trim().toLowerCase();
  if (normalizedEdition === 'personal') {
    return { ok: true, mode: 'personal-exempt' };
  }

  const baseUrl = normalizeUrl(billingUrl);
  if (!baseUrl) {
    return {
      ok: false,
      code: 'ENTITLEMENT_URL_REQUIRED',
      message: 'Billing URL is required to verify active subscription entitlement.',
    };
  }
  if (!allowInsecureForTests && !baseUrl.startsWith('https://')) {
    return {
      ok: false,
      code: 'ENTITLEMENT_URL_INSECURE',
      message: 'Billing URL must use https:// to verify active subscription entitlement.',
    };
  }

  let token = String(billingToken ?? '').trim();
  if (!token) {
    token = await loadStoredSessionToken(sessionPath);
  }
  if (!token) {
    return {
      ok: false,
      code: 'ENTITLEMENT_TOKEN_REQUIRED',
      message: 'Sign in with your OMNIS account (`prism-v5 login <email>`) to verify active subscription entitlement.',
    };
  }

  const capHours = clampNonNegativeInt(maxOfflineGraceHours);
  const tokenHash = sha256Hex(token);
  const endpoint = `${baseUrl}/api/entitlement`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const resp = await fetchImpl(endpoint, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
      },
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!resp.ok) {
      if (cachePath) await rm(cachePath, { force: true }).catch(() => {});
      return {
        ok: false,
        code: 'ENTITLEMENT_REFUSED',
        status: resp.status,
        message: resp.status === 401
          ? 'OMNIS billing session is invalid or expired. Please log in again.'
          : `OMNIS entitlement check refused (HTTP ${resp.status}).`,
      };
    }

    const body = await resp.json();
    if (!body || body.ok !== true || body.entitled !== true || body.planStatus !== 'active') {
      if (cachePath) await rm(cachePath, { force: true }).catch(() => {});
      return {
        ok: false,
        code: 'ENTITLEMENT_INACTIVE',
        planStatus: body?.planStatus ?? 'inactive',
        message: 'An active OMNIS paid plan is required.',
      };
    }

    const serverGraceHours = clampNonNegativeInt(body.offlineGraceHours);
    const offlineGraceHours = Math.min(serverGraceHours, capHours);

    if (cachePath && offlineGraceHours > 0) {
      const cacheDir = dirname(cachePath);
      await mkdir(cacheDir, { recursive: true, mode: 0o700 });
      await chmod(cacheDir, 0o700).catch(() => {});
      await writeFile(
        cachePath,
        JSON.stringify({
          billingUrl: baseUrl,
          tokenHash,
          verifiedAtMs: nowMs,
          offlineGraceHours,
        }),
        { encoding: 'utf8', mode: 0o600 },
      );
      await chmod(cachePath, 0o600).catch(() => {});
    } else if (cachePath) {
      await rm(cachePath, { force: true }).catch(() => {});
    }

    return {
      ok: true,
      entitled: true,
      planStatus: body.planStatus,
      availableCredits: body.availableCredits ?? 0,
      offlineGraceHours,
    };
  } catch (err) {
    clearTimeout(timer);
    if (cachePath && capHours > 0) {
      try {
        const cached = JSON.parse(await readFile(cachePath, 'utf8'));
        const effectiveGraceHours = Math.min(clampNonNegativeInt(cached.offlineGraceHours), capHours);
        const graceMs = effectiveGraceHours * 3600 * 1000;
        if (
          cached.billingUrl === baseUrl
          && cached.tokenHash === tokenHash
          && graceMs > 0
          && Number.isFinite(Number(cached.verifiedAtMs))
          && nowMs >= Number(cached.verifiedAtMs)
          && nowMs - Number(cached.verifiedAtMs) <= graceMs
        ) {
          return {
            ok: true,
            entitled: true,
            mode: 'offline-grace',
            offlineGraceHours: effectiveGraceHours,
          };
        }
      } catch {
        // Fall through to fail-closed refusal
      }
    }
    return {
      ok: false,
      code: 'ENTITLEMENT_UNREACHABLE',
      message: `Unable to verify OMNIS entitlement against ${baseUrl}: ${err?.message ?? 'network error'}`,
    };
  }
}
