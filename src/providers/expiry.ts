/** Expiry of signed or expiring URLs. Used to cap cache TTLs and to decide which candidates go through `/play`. */

const TEN_YEARS_SEC = 10 * 365 * 86400;
const EXPIRY_PARAMS = ['Expires', 'expires', 'expire', 'e'];

function plausible(value: number, nowSec: number): number | undefined {
  // Milliseconds epoch values are folded to seconds.
  const seconds = value > 1e12 ? Math.floor(value / 1000) : value;
  return Number.isFinite(seconds) && seconds > nowSec - 86400 && seconds < nowSec + TEN_YEARS_SEC
    ? Math.floor(seconds)
    : undefined;
}

/** CloudFront custom policy (`Policy=` base64url JSON) → `DateLessThan` epoch seconds. */
function policyExpiry(policy: string): number | undefined {
  try {
    const json = Buffer.from(
      policy.replace(/-/g, '+').replace(/_/g, '=').replace(/~/g, '/'),
      'base64',
    ).toString('utf8');
    const parsed = JSON.parse(json) as {
      Statement?: { Condition?: { DateLessThan?: { 'AWS:EpochTime'?: number } } }[];
    };
    return parsed.Statement?.[0]?.Condition?.DateLessThan?.['AWS:EpochTime'];
  } catch {
    return undefined;
  }
}

/** Epoch seconds when the URL stops working, or undefined when it carries no plausible expiry. */
export function parseExpiry(
  rawUrl: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): number | undefined {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return undefined;
  }
  const found: number[] = [];
  for (const name of EXPIRY_PARAMS) {
    const value = url.searchParams.get(name);
    if (value && /^\d{9,13}$/.test(value)) {
      const ok = plausible(Number(value), nowSec);
      if (ok !== undefined) found.push(ok);
    }
  }
  const policy = url.searchParams.get('Policy');
  if (policy) {
    const value = policyExpiry(policy);
    const ok = value === undefined ? undefined : plausible(value, nowSec);
    if (ok !== undefined) found.push(ok);
  }
  return found.length ? Math.min(...found) : undefined;
}

/** URL identity without credentials and expiry, so a re-signed URL keeps the same candidate id. */
export function stableUrlKey(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    for (const name of [...url.searchParams.keys()]) {
      if (/^(expires?|expire|e|signature|key-pair-id|policy|token|x-amz-.*)$/i.test(name))
        url.searchParams.delete(name);
    }
    return url.href;
  } catch {
    return rawUrl;
  }
}
