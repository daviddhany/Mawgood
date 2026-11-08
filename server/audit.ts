import type { Ctx } from './context.ts';
import { newId } from './crypto.ts';
import { one, run } from './db.ts';

export type Actor = { id: string | null; role: string | null; ip?: string | null };

export const SYSTEM: Actor = { id: null, role: 'system' };

export async function audit(
  ctx: Ctx,
  actor: Actor,
  action: string,
  target?: { type: string; id: string | null },
  details: Record<string, unknown> = {},
): Promise<void> {
  await run(
    ctx.db,
    'INSERT INTO audit_log (at, actor_id, actor_role, action, target_type, target_id, details, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ctx.now(),
    actor.id,
    actor.role,
    action,
    target?.type ?? null,
    target?.id ?? null,
    JSON.stringify(details),
    actor.ip ?? null,
  );
}

export type AlertType =
  | 'account_locked'
  | 'repeated_failed_scans'
  | 'new_device'
  | 'shared_device'
  | 'implausible_travel'
  | 'outside_geofence'
  | 'repeated_failed_mfa'
  | 'device_replacement_requested';

/** Raises a security alert, de-duplicated per user+type while one is still open in the last hour. */
export async function raiseAlert(
  ctx: Ctx,
  type: AlertType,
  severity: 'low' | 'medium' | 'high',
  userId: string | null,
  details: Record<string, unknown> = {},
  branchId: string | null = null,
): Promise<void> {
  const existing = await one(
    ctx.db,
    "SELECT id FROM security_alerts WHERE type = ? AND COALESCE(user_id, '') = COALESCE(?, '') AND status = 'open' AND created_at > ?",
    type,
    userId,
    ctx.now() - 3600_000,
  );
  if (existing) return;
  await run(
    ctx.db,
    'INSERT INTO security_alerts (id, type, severity, user_id, branch_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    newId(),
    type,
    severity,
    userId,
    branchId,
    JSON.stringify(details),
    ctx.now(),
  );
  await audit(ctx, { id: null, role: 'system' }, 'security.alert_raised', { type: 'user', id: userId }, { alert: type, ...details });
}
