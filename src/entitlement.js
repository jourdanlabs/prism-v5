import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function normalizeUrl(raw) {
  return String(raw ?? '').trim().replace(/\/+$/, '');
}

/**
 * Verifies active OMNIS paid entitlement against `omnis-billing` (`GET /api/entitlement`).
 *
 * Fail-closed rules:
 * - In `personal` edition (when `requireEntitlement` is false), entitlement check is skipped.
 * - In `public`/`sales` editions, whenever `billingUrl` is configured (or `requireEntitlement` is true):
 *   - Missing bearer token -> REFUSED (`ENTITLEMENT_TOKEN_REQUIRED`)
 *   - Non-200 / `entitled !== true` / `planStatus !== 'active'` -> REFUSED (`ENTITLEMENT_REFUSED`) & cache cleared
 *   - Network failure -> allowed ONLY within server-granted `offlineGraceHours` for the same token+URL; otherwise REFUSED (`ENTITLEMENT_UNREACHABLE`)
 */
export async function verifyEntitlement({
  edition = 'public',
  billingUrl = process.env.OMNIS_BILLING_URL ?? '',
  billingToken = process.env.OMNIS_BILLING_TOKEN ?? '',
  requireEntitlement = false,
  fetchImpl = globalThis.fetch,
  cachePath = process.env.OMNIS_ENTITLEMENT_CACHE_PATH ?? '',
  timeoutMs = 5000,
  nowMs = Date.now(),
} = {}) {
  const normalizedEdition = String(edition).trim().toLowerCase();
  const baseUrl = normalizeUrl(billingUrl);
  const enforce = requireEntitlement || (normalizedEdition !== 'personal' && baseUrl.length > 0);

  if (!enforce) {
    return { ok: true, mode: normalizedEdition === 'personal' ? 'personal-bypass' : 'offline-unconfigured' };
  }
  if (!baseUrl) {
    return {
      ok: false,
      code: 'ENTITLEMENT_URL_REQUIRED',
      message: 'OMNIS_BILLING_URL is required to verify active subscription entitlement.',
    };
  }
  const token = String(billingToken ?? '').trim();
  if (!token) {
    return {
      ok: false,
      code: 'ENTITLEMENT_TOKEN_REQUIRED',
      message: 'Sign in with your OMNIS account (OMNIS_BILLING_TOKEN) to verify active subscription entitlement.',
    };
  }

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

    const offlineGraceHours = Number.isFinite(Number(body.offlineGraceHours))
      ? Math.max(0, Math.floor(Number(body.offlineGraceHours)))
      : 0;

    if (cachePath && offlineGraceHours > 0) {
      await mkdir(dirname(cachePath), { recursive: true });
      await writeFile(
        cachePath,
        JSON.stringify({
          billingUrl: baseUrl,
          tokenHash,
          verifiedAtMs: nowMs,
          offlineGraceHours,
        }),
        'utf8',
      );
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
    if (cachePath) {
      try {
        const cached = JSON.parse(await readFile(cachePath, 'utf8'));
        const graceMs = Number(cached.offlineGraceHours ?? 0) * 3600 * 1000;
        if (
          cached.billingUrl === baseUrl
          && cached.tokenHash === tokenHash
          && graceMs > 0
          && nowMs >= Number(cached.verifiedAtMs)
          && nowMs - Number(cached.verifiedAtMs) <= graceMs
        ) {
          return {
            ok: true,
            entitled: true,
            mode: 'offline-grace',
            offlineGraceHours: Number(cached.offlineGraceHours),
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
