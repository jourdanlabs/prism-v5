import { BILLING_URL, EDITION } from './edition.js';
import { verifyEntitlement } from './entitlement.js';

const check = await verifyEntitlement({
  edition: EDITION,
  billingUrl: BILLING_URL,
  billingToken: process.env.OMNIS_BILLING_TOKEN ?? '',
});
process.stdout.write(JSON.stringify(check));
if (!check.ok) process.exitCode = 1;
