import { HttpError } from './errors.ts';

type Bucket = { count: number; resetAt: number };

/**
 * Fixed-window in-memory limiter. Adequate for a single server process; when running several
 * instances, replace with a shared store (e.g. Redis) so limits apply across instances.
 */
export class RateLimiter {
  private buckets = new Map<string, Bucket>();
  private now: () => number;
  private lastSweep = 0;

  constructor(now: () => number) {
    this.now = now;
  }

  hit(key: string, limit: number, windowMs: number): { allowed: boolean; retryAfterMs: number } {
    const now = this.now();
    if (now - this.lastSweep > 60_000) this.sweep(now);
    let b = this.buckets.get(key);
    if (!b || b.resetAt <= now) {
      b = { count: 0, resetAt: now + windowMs };
      this.buckets.set(key, b);
    }
    b.count++;
    return { allowed: b.count <= limit, retryAfterMs: Math.max(0, b.resetAt - now) };
  }

  enforce(key: string, limit: number, windowMs: number): void {
    const r = this.hit(key, limit, windowMs);
    if (!r.allowed) {
      throw new HttpError(429, 'rate_limited', 'Too many attempts. Please wait and try again.', {
        retryAfterSeconds: Math.ceil(r.retryAfterMs / 1000),
      });
    }
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }

  clear(): void {
    this.buckets.clear();
  }

  private sweep(now: number) {
    this.lastSweep = now;
    for (const [k, b] of this.buckets) if (b.resetAt <= now) this.buckets.delete(k);
  }
}
