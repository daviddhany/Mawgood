import type { Ctx } from './context.ts';
import { HttpError } from './context.ts';
import { all, run } from './db.ts';
import { isValidTimeZone } from './time.ts';

type Spec =
  | { type: 'int'; default: number; min: number; max: number }
  | { type: 'bool'; default: boolean }
  | { type: 'enum'; default: string; values: string[] }
  | { type: 'string'; default: string; max: number; validate?: (v: string) => boolean };

export const SETTINGS_SPEC = {
  org_name: { type: 'string', default: 'Mawgood', max: 80 },
  org_timezone: { type: 'string', default: 'Africa/Cairo', max: 64, validate: isValidTimeZone },
  qr_refresh_seconds: { type: 'int', default: 5, min: 5, max: 60 },
  qr_grace_seconds: { type: 'int', default: 5, min: 0, max: 15 },
  scan_session_ttl_seconds: { type: 'int', default: 120, min: 30, max: 600 },
  min_event_interval_minutes: { type: 'int', default: 5, min: 1, max: 120 },
  outside_schedule_policy: { type: 'enum', default: 'flag', values: ['allow', 'flag', 'reject'] },
  // auto: every valid scan counts as recorded; risk signals are shown to Admins but need no approval.
  // manual: flagged scans and photo exceptions wait in the review queue.
  scan_review_policy: { type: 'enum', default: 'auto', values: ['auto', 'manual'] },
  allow_selfie_exceptions: { type: 'bool', default: true },
  selfie_retention_days: { type: 'int', default: 30, min: 1, max: 365 },
  // enforce: employees can only scan from an approved device (others need Admin approval).
  device_policy: { type: 'enum', default: 'enforce', values: ['off', 'flag', 'enforce'] },
  // Cryptographic device binding: attendance requests must be signed by the employee's approved
  // device key. optional = verify when signed, flag when not (rollout); off = not used.
  device_binding: { type: 'enum', default: 'required', values: ['off', 'optional', 'required'] },
  // Employees have one active sign-in; signing in elsewhere signs out the other devices.
  single_session: { type: 'bool', default: true },
  require_mfa_for_admins: { type: 'bool', default: true },
  session_idle_minutes: { type: 'int', default: 30, min: 5, max: 720 },
  session_absolute_hours: { type: 'int', default: 12, min: 1, max: 720 },
  failed_scan_alert_threshold: { type: 'int', default: 5, min: 2, max: 50 },
  location_max_accuracy_m: { type: 'int', default: 150, min: 10, max: 5000 },
  implausible_speed_kmh: { type: 'int', default: 150, min: 20, max: 1000 },
  login_lockout_threshold: { type: 'int', default: 5, min: 3, max: 20 },
  login_lockout_minutes: { type: 'int', default: 15, min: 1, max: 1440 },
} satisfies Record<string, Spec>;

export type SettingKey = keyof typeof SETTINGS_SPEC;
export type Settings = {
  [K in SettingKey]: (typeof SETTINGS_SPEC)[K]['default'] extends number
    ? number
    : (typeof SETTINGS_SPEC)[K]['default'] extends boolean
      ? boolean
      : string;
};

export async function getSettings(ctx: Ctx): Promise<Settings> {
  const out: Record<string, unknown> = {};
  for (const [k, spec] of Object.entries(SETTINGS_SPEC)) out[k] = spec.default;
  for (const row of await all(ctx.db, 'SELECT key, value FROM settings')) {
    if (row.key in SETTINGS_SPEC) out[row.key] = JSON.parse(row.value);
  }
  return out as Settings;
}

export function validateSettingsPatch(patch: Record<string, unknown>): Partial<Settings> {
  if (!patch || typeof patch !== 'object') throw new HttpError(400, 'invalid_input');
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    const spec = (SETTINGS_SPEC as Record<string, Spec>)[k];
    if (!spec) throw new HttpError(400, 'unknown_setting', `Unknown setting ${k}`);
    if (spec.type === 'int') {
      if (!Number.isInteger(v) || (v as number) < spec.min || (v as number) > spec.max) {
        throw new HttpError(400, 'invalid_setting', `${k} must be an integer between ${spec.min} and ${spec.max}`);
      }
    } else if (spec.type === 'bool') {
      if (typeof v !== 'boolean') throw new HttpError(400, 'invalid_setting', `${k} must be true or false`);
    } else if (spec.type === 'enum') {
      if (!spec.values.includes(v as string)) throw new HttpError(400, 'invalid_setting', `${k} must be one of ${spec.values.join(', ')}`);
    } else {
      if (typeof v !== 'string' || !v.trim() || v.length > spec.max || (spec.validate && !spec.validate(v))) {
        throw new HttpError(400, 'invalid_setting', `${k} is not valid`);
      }
    }
    out[k] = v;
  }
  return out as Partial<Settings>;
}

export async function saveSettings(ctx: Ctx, patch: Partial<Settings>, actorId: string): Promise<void> {
  for (const [k, v] of Object.entries(patch)) {
    await run(
      ctx.db,
      'INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by',
      k,
      JSON.stringify(v),
      ctx.now(),
      actorId,
    );
  }
}

/** SQL condition for scans that still need an Admin decision under the current review policy. */
export function needsReviewSql(settings: Settings, alias = ''): string {
  const p = alias ? `${alias}.` : '';
  const statuses = settings.scan_review_policy === 'manual' ? "('pending_review', 'exception')" : "('pending_review')";
  return `${p}verification_status IN ${statuses} AND ${p}reviewed_at IS NULL`;
}
