import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';

/** scrypt parameters of new hashes: N = 2^14, r = 8, p = 1 (about 50 ms; the Node default and the OWASP minimum). */
const N = 16384;
const R = 8;
const P = 1;
const KEY_LENGTH = 32;
const MAX_MEMORY = 64 * 1024 * 1024;
export const MIN_PASSWORD_LENGTH = 12;
/** A longer candidate is refused before hashing, so a login form cannot be used to make the server hash megabytes. */
export const MAX_PASSWORD_LENGTH = 1024;

export interface ParsedHash {
  n: number;
  r: number;
  p: number;
  salt: Buffer;
  hash: Buffer;
}

/** `scrypt$N$r$p$salt$hash`, with salt and hash in base64url. Null for anything that is not that format. */
export function parsePasswordHash(stored: string): ParsedHash | null {
  const parts = stored.trim().split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const [n, r, p] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  const ok = (v: number, max: number) => Number.isInteger(v) && v >= 1 && v <= max;
  // N must be a power of two; the bounds keep a mistyped value from asking for gigabytes.
  if (!ok(n, 1 << 20) || (n & (n - 1)) !== 0 || n < 2 || !ok(r, 32) || !ok(p, 16)) return null;
  if (128 * n * r > MAX_MEMORY) return null;
  const salt = Buffer.from(parts[4]!, 'base64url');
  const hash = Buffer.from(parts[5]!, 'base64url');
  if (salt.length < 8 || hash.length < 16) return null;
  return { n, r, p, salt, hash };
}

/** A new hash of `password` in the stored format. Synchronous: used by the CLI and once at start. */
export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, KEY_LENGTH, { N, r: R, p: P, maxmem: MAX_MEMORY });
  return ['scrypt', N, R, P, salt.toString('base64url'), hash.toString('base64url')].join('$');
}

/** Synchronous check, for the one comparison at start (a stored credential record against the configured password). */
export function verifyPasswordSync(candidate: string, stored: ParsedHash): boolean {
  if (candidate.length > MAX_PASSWORD_LENGTH) return false;
  try {
    const derived = scryptSync(candidate, stored.salt, stored.hash.length, {
      N: stored.n,
      r: stored.r,
      p: stored.p,
      maxmem: MAX_MEMORY,
    });
    return timingSafeEqual(derived, stored.hash);
  } catch {
    return false;
  }
}

/**
 * Checks a candidate against a stored hash: the candidate is always hashed with the stored parameters and compared
 * with `timingSafeEqual`, never as text. Asynchronous, so a login attempt does not block the event loop.
 */
export function verifyPassword(candidate: string, stored: ParsedHash): Promise<boolean> {
  if (candidate.length > MAX_PASSWORD_LENGTH) return Promise.resolve(false);
  return new Promise((resolve) => {
    scrypt(
      candidate,
      stored.salt,
      stored.hash.length,
      { N: stored.n, r: stored.r, p: stored.p, maxmem: MAX_MEMORY },
      (error, derived) => resolve(!error && timingSafeEqual(derived, stored.hash)),
    );
  });
}

/**
 * Where password checks happen. Below `threshold` failures (within `windowMs`) at most `concurrency` checks run at once, so a
 * flood of guesses cannot occupy the thread pool that DNS and file access of the addon routes share. From the threshold on
 * every check goes through one queue and starts `delayMs` after the previous one ended: a guesser, from however many addresses,
 * is held to one attempt per delay. Nobody is locked out (that would let anyone block the owner); a queue longer than
 * `maxQueue` answers "busy" at once.
 */
export function createLoginGate(options: {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  threshold?: number;
  windowMs?: number;
  delayMs?: number;
  concurrency?: number;
  maxQueue?: number;
}) {
  const {
    now,
    sleep,
    threshold = 10,
    windowMs = 15 * 60_000,
    delayMs = 2000,
    concurrency = 2,
    maxQueue = 50,
  } = options;
  let failures: number[] = [];
  const armed = () => {
    const t = now();
    failures = failures.filter((at) => t - at < windowMs);
    return failures.length >= threshold;
  };
  const recordFailure = () => {
    failures.push(now());
    if (failures.length > 1000) failures = failures.slice(-1000);
  };
  let serial: Promise<unknown> = Promise.resolve();
  let waiting = 0;
  let running = 0;
  const free: (() => void)[] = [];
  const release = () => {
    running -= 1;
    free.shift()?.();
  };

  return {
    /** `ok`, `bad` (wrong password), or `busy` (too many attempts are waiting). */
    async verify(candidate: string, stored: ParsedHash): Promise<'ok' | 'bad' | 'busy'> {
      if (waiting >= maxQueue) return 'busy';
      waiting += 1;
      let result: boolean;
      try {
        if (armed()) {
          const turn = serial.then(async () => {
            await sleep(delayMs);
            return verifyPassword(candidate, stored);
          });
          serial = turn.catch(() => undefined);
          result = await turn;
        } else {
          while (running >= concurrency) await new Promise<void>((resolve) => free.push(resolve));
          running += 1;
          try {
            result = await verifyPassword(candidate, stored);
          } finally {
            release();
          }
        }
      } finally {
        waiting -= 1;
      }
      if (!result) recordFailure();
      return result ? 'ok' : 'bad';
    },
  };
}
