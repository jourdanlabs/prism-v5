// Build-time edition manifest (stamped by scripts/build-edition.mjs; never read from runtime env).
export const ALLOWED_EDITIONS = Object.freeze(['personal', 'public', 'sales']);

export const EDITION = 'public';
export const EDITION_LABEL = 'OMNIS PRISM v5 (Public)';
export const PRODUCT_VERSION = '5.0.0';
export const BILLING_URL = 'https://omnis-billing.fly.dev';
export const MAX_OFFLINE_GRACE_HOURS = 0;
export const RECHECK_TTL_MS = 300_000;
