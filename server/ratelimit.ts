import { one, run, type DB } from './db.ts';
import { HttpError } from './errors.ts';

/**
 * Fixed-window limiter stored in Postgres, so limits hold across serverless instances.
 * One atomic upsert per hit: the window resets when it has expired, otherwise the count grows.
 */
export class RateLimiter {
  private db: DB;
  private now: () => number;

  constructor(db: DB, now: () => number) {
    this.db = db;
    this.now = now;
  }

  async hit(key: string, limit: number, windowMs: number): Promise<{ allowed: boolean; retryAfterMs: number }> {
    const now = this.now();
    const row = (await one(
      this.db,
      `INSERT INTO rate_limits (key, count, reset_at) VALUES (?, 1, ?)
       ON CONFLICT (key) DO UPDATE SET
         count = CASE WHEN rate_limits.reset_at <= ? THEN 1 ELSE rate_limits.count + 1 END,
         reset_at = CASE WHEN rate_limits.reset_at <= ? THEN EXCLUDED.reset_at ELSE rate_limits.reset_at END
       RETURNING count, reset_at`,
      key,
      now + windowMs,
      now,
      now,
    ))!;
    return { allowed: row.count <= limit, retryAfterMs: Math.max(0, row.reset_at - now) };
  }

  async enforce(key: string, limit: number, windowMs: number): Promise<void> {
    const r = await this.hit(key, limit, windowMs);
    if (!r.allowed) {
      throw new HttpError(429, 'rate_limited', 'Too many attempts. Please wait and try again.', {
        retryAfterSeconds: Math.ceil(r.retryAfterMs / 1000),
      });
    }
  }

  async reset(key: string): Promise<void> {
    await run(this.db, 'DELETE FROM rate_limits WHERE key = ?', key);
  }

  async clear(): Promise<void> {
    await run(this.db, 'DELETE FROM rate_limits');
  }

  /** Removes expired windows (run by the scheduled job). */
  async sweep(): Promise<void> {
    await run(this.db, 'DELETE FROM rate_limits WHERE reset_at <= ?', this.now());
  }
}
