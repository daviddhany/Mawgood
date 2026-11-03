import type { Config } from './config.ts';
import type { DB } from './db.ts';
import { RateLimiter } from './ratelimit.ts';

export { HttpError } from './errors.ts';

export type Ctx = {
  config: Config;
  db: DB;
  /** Server clock. Everything attendance-related uses this, never client time. Tests replace it. */
  now: () => number;
  limiter: RateLimiter;
};

export function createCtx(config: Config, db: DB, now: () => number = Date.now): Ctx {
  return { config, db, now, limiter: new RateLimiter(now) };
}
