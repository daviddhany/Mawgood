import { closeStaleShifts } from './attendance.ts';
import { audit, SYSTEM } from './audit.ts';
import type { Ctx } from './context.ts';
import { run } from './db.ts';
import { runRetention } from './selfies.ts';

/**
 * Housekeeping: missed clock-outs, scan-session expiry, selfie retention and data minimisation.
 * Locally a timer runs it every 10 minutes; on Vercel, a daily Cron Job calls /api/cron/jobs.
 * Nothing here is urgent: scans already close stale shifts and expire old sessions themselves.
 */
export async function runJobs(ctx: Ctx): Promise<{ missedClockOuts: number; selfiesDeleted: number }> {
  const now = ctx.now();
  const missedClockOuts = await closeStaleShifts(ctx, null);
  await run(ctx.db, "UPDATE scan_sessions SET status = 'expired' WHERE status = 'awaiting_selfie' AND expires_at < ?", now);
  await run(ctx.db, 'DELETE FROM scan_failures WHERE created_at < ?', now - 30 * 86400_000);
  await run(ctx.db, 'DELETE FROM qr_tokens WHERE expires_at < ? AND id NOT IN (SELECT qr_token_id FROM scan_sessions)', now - 3600_000);
  await run(
    ctx.db,
    'DELETE FROM sessions WHERE (revoked_at IS NOT NULL OR expires_at < ?) AND created_at < ? AND id NOT IN (SELECT auth_session_id FROM scan_sessions)',
    now,
    now - 90 * 86400_000,
  );
  await run(ctx.db, 'DELETE FROM device_challenges WHERE expires_at < ?', now - 86400_000);
  await ctx.limiter.sweep();
  const { deleted } = await runRetention(ctx);
  if (missedClockOuts) await audit(ctx, SYSTEM, 'jobs.missed_clock_outs', { type: 'shift', id: null }, { count: missedClockOuts });
  return { missedClockOuts, selfiesDeleted: deleted };
}
