import { Router } from 'express';
import { userSummary } from './admin.ts';
import { createUserHandler, refExists, resetPasswordHandler, ROLES } from './accounts.ts';
import { audit } from './audit.ts';
import { revokeUserSessions } from './auth.ts';
import type { Ctx } from './context.ts';
import { HttpError } from './context.ts';
import { hashPassword, newId } from './crypto.ts';
import { all, one, run, tx, type Row } from './db.ts';
import { ADMIN_ROLES, bool, getAuth, idParam, intIn, noStore, oneOf, reason, requireAuth, requireRecentAuth, str, SUPER_ROLES } from './http.ts';
import { createDisplayPairing } from './qr.ts';
import { runRetention } from './selfies.ts';
import { getSettings, saveSettings, validateSettingsPatch } from './settings.ts';
import { dateRange, isDate, isHHMM, isValidTimeZone } from './time.ts';

async function activeSuperAdmins(ctx: Ctx): Promise<number> {
  return Number((await one(ctx.db, "SELECT COUNT(*) AS n FROM users WHERE role = 'super_admin' AND status = 'active'"))!.n);
}

export function superRoutes(ctx: Ctx): Router {
  const r = Router();
  // Admins may manage the organisation structure (departments, locations, working hours, holidays).
  // Everything else under /super (accounts, kiosk pairing, settings, audit, security) is Super Admin only.
  const ADMIN_ORG_PATH = /^\/super\/(org|departments(\/[^/]+)?|branches(\/[^/]+)?|schedules(\/[^/]+)?|holidays(\/[^/]+)?)$/;
  r.use('/super', noStore, (req, res, next) => requireAuth(ADMIN_ORG_PATH.test(req.originalUrl.split('?')[0].replace(/^\/api/, '')) ? ADMIN_ROLES : SUPER_ROLES)(req, res, next));
  const recent = requireRecentAuth(ctx);

  // ---------- Accounts ----------

  r.post('/super/users', recent, createUserHandler(ctx));

  r.patch('/super/users/:id', async (req, res) => {
    const auth = getAuth(req);
    const u = await one(ctx.db, 'SELECT * FROM users WHERE id = ?', idParam(req.params.id));
    if (!u) throw new HttpError(404, 'not_found', 'Not found.');
    const b = req.body ?? {};
    const changes: Record<string, unknown> = {};
    const sets: string[] = [];
    const params: any[] = [];
    const set = (col: string, v: unknown, key: string) => {
      sets.push(`${col} = ?`);
      params.push(v);
      changes[key] = v;
    };
    if ('fullName' in b) set('full_name', str(b.fullName, 'fullName', { max: 120 }), 'fullName');
    if ('branchId' in b) set('branch_id', await refExists(ctx, 'branches', b.branchId), 'branchId');
    if ('departmentId' in b) set('department_id', await refExists(ctx, 'departments', b.departmentId), 'departmentId');
    if ('scheduleId' in b) set('schedule_id', await refExists(ctx, 'schedules', b.scheduleId), 'scheduleId');
    if ('role' in b) {
      const role = oneOf(b.role, 'role', ROLES);
      if (role !== u.role) {
        if (ctx.now() - auth.session.auth_at > 15 * 60_000) throw new HttpError(401, 'reauth_required', 'Please confirm your password to continue.');
        if (u.id === auth.user.id) throw new HttpError(403, 'self_role_change', 'You cannot change your own role.');
        if (u.role === 'super_admin' && await activeSuperAdmins(ctx) <= 1) throw new HttpError(409, 'last_super_admin', 'At least one active Super Admin is required.');
        set('role', role, 'role');
        if (role !== 'admin') set('can_review_selfies', 0, 'canReviewSelfies');
      }
    }
    const finalRole = (changes.role as string) ?? u.role;
    if ('canReviewSelfies' in b) {
      const v = bool(b.canReviewSelfies, 'canReviewSelfies');
      if (v && finalRole !== 'admin') throw new HttpError(400, 'invalid_input', 'Only Admin accounts can be photo reviewers (Super Admins already can).');
      set('can_review_selfies', v ? 1 : 0, 'canReviewSelfies');
    }
    if ('selfieExempt' in b) {
      const v = bool(b.selfieExempt, 'selfieExempt');
      const why = v ? reason(b.selfieExemptReason) : null;
      set('selfie_exempt', v ? 1 : 0, 'selfieExempt');
      set('selfie_exempt_reason', why, 'selfieExemptReason');
    }
    if (!sets.length) throw new HttpError(400, 'no_change', 'Nothing to update.');
    sets.push('updated_at = ?');
    params.push(ctx.now());
    await run(ctx.db, `UPDATE users SET ${sets.join(', ')} WHERE id = ?`, ...params, u.id);
    if (changes.role) await revokeUserSessions(ctx, u.id, 'role_changed');
    await audit(ctx, auth.actor, 'user.updated', { type: 'user', id: u.id }, { changes, previousRole: u.role });
    res.json({ user: userSummary((await one(ctx.db, 'SELECT * FROM users WHERE id = ?', u.id))!) });
  });

  r.post('/super/users/:id/deactivate', async (req, res) => {
    const auth = getAuth(req);
    const u = await one(ctx.db, 'SELECT * FROM users WHERE id = ?', idParam(req.params.id));
    if (!u) throw new HttpError(404, 'not_found', 'Not found.');
    if (u.id === auth.user.id) throw new HttpError(403, 'self_deactivate', 'You cannot deactivate your own account.');
    if (u.role === 'super_admin' && await activeSuperAdmins(ctx) <= 1) throw new HttpError(409, 'last_super_admin', 'At least one active Super Admin is required.');
    const why = reason(req.body?.reason);
    await run(ctx.db, "UPDATE users SET status = 'deactivated', updated_at = ? WHERE id = ?", ctx.now(), u.id);
    const n = await revokeUserSessions(ctx, u.id, 'deactivated');
    await run(ctx.db, "UPDATE shifts SET status = 'missed_clock_out', updated_at = ? WHERE user_id = ? AND status = 'open'", ctx.now(), u.id);
    await audit(ctx, auth.actor, 'user.deactivated', { type: 'user', id: u.id }, { reason: why, sessionsRevoked: n });
    res.json({ ok: true });
  });

  r.post('/super/users/:id/reactivate', async (req, res) => {
    const auth = getAuth(req);
    const u = await one(ctx.db, 'SELECT * FROM users WHERE id = ?', idParam(req.params.id));
    if (!u) throw new HttpError(404, 'not_found', 'Not found.');
    const why = reason(req.body?.reason);
    await run(ctx.db, "UPDATE users SET status = 'active', failed_login_count = 0, locked_until = NULL, updated_at = ? WHERE id = ?", ctx.now(), u.id);
    await audit(ctx, auth.actor, 'user.reactivated', { type: 'user', id: u.id }, { reason: why });
    res.json({ ok: true });
  });

  r.post('/super/users/:id/reset-password', recent, resetPasswordHandler(ctx));

  r.post('/super/users/:id/reset-mfa', recent, async (req, res) => {
    const auth = getAuth(req);
    const u = await one(ctx.db, 'SELECT * FROM users WHERE id = ?', idParam(req.params.id));
    if (!u) throw new HttpError(404, 'not_found', 'Not found.');
    if (u.id === auth.user.id) throw new HttpError(403, 'self_mfa_reset', 'Another Super Admin must reset your MFA.');
    const why = reason(req.body?.reason);
    await run(ctx.db, 'UPDATE users SET totp_secret_enc = NULL, totp_enabled = 0, totp_last_step = NULL, updated_at = ? WHERE id = ?', ctx.now(), u.id);
    await revokeUserSessions(ctx, u.id, 'mfa_reset');
    await audit(ctx, auth.actor, 'user.mfa_reset', { type: 'user', id: u.id }, { reason: why });
    res.json({ ok: true });
  });

  // ---------- Sessions & devices ----------

  r.get('/super/users/:id/security', async (req, res) => {
    const id = idParam(req.params.id);
    res.json({
      sessions: await all(ctx.db, 'SELECT id, ip, user_agent, created_at, last_seen_at, expires_at, revoked_at, revoked_reason FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 30', id),
      devices: await all(ctx.db, 'SELECT id, label, status, first_seen_at, last_seen_at, decided_at FROM devices WHERE user_id = ? ORDER BY last_seen_at DESC', id),
    });
  });

  r.post('/super/sessions/:id/revoke', async (req, res) => {
    const auth = getAuth(req);
    const s = await one(ctx.db, 'SELECT * FROM sessions WHERE id = ?', idParam(req.params.id));
    if (!s) throw new HttpError(404, 'not_found', 'Not found.');
    await run(ctx.db, "UPDATE sessions SET revoked_at = ?, revoked_reason = 'revoked_by_admin' WHERE id = ? AND revoked_at IS NULL", ctx.now(), s.id);
    await audit(ctx, auth.actor, 'session.revoked', { type: 'session', id: s.id }, { userId: s.user_id });
    res.json({ ok: true });
  });

  r.post('/super/users/:id/revoke-sessions', async (req, res) => {
    const auth = getAuth(req);
    const id = idParam(req.params.id);
    const n = await revokeUserSessions(ctx, id, 'revoked_by_admin', id === auth.user.id ? auth.session.id : undefined);
    await audit(ctx, auth.actor, 'session.revoked_all', { type: 'user', id }, { count: n });
    res.json({ revoked: n });
  });

  r.post('/super/devices/:id/:action', async (req, res) => {
    const auth = getAuth(req);
    const action = oneOf(req.params.action, 'action', ['trust', 'revoke'] as const);
    const d = await one(ctx.db, 'SELECT * FROM devices WHERE id = ?', idParam(req.params.id));
    if (!d) throw new HttpError(404, 'not_found', 'Not found.');
    const why = reason(req.body?.reason);
    await tx(ctx.db, async () => {
      await run(ctx.db, 'UPDATE devices SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?', action === 'trust' ? 'trusted' : 'revoked', auth.user.id, ctx.now(), d.id);
      if (action === 'revoke') await run(ctx.db, "UPDATE sessions SET revoked_at = ?, revoked_reason = 'device_revoked' WHERE device_id = ? AND revoked_at IS NULL", ctx.now(), d.id);
    });
    await audit(ctx, auth.actor, `device.${action === 'trust' ? 'trusted' : 'revoked'}`, { type: 'device', id: d.id }, { userId: d.user_id, reason: why });
    res.json({ ok: true });
  });

  // ---------- Organisation: branches, displays, departments, schedules, holidays ----------

  r.get('/super/org', async (req, res) => {
    const isSuper = getAuth(req).user.role === 'super_admin';
    const segments = await all(ctx.db, 'SELECT schedule_id, weekday, start_time, end_time FROM schedule_segments ORDER BY weekday, start_time');
    res.json({
      branches: await all(ctx.db, 'SELECT * FROM branches ORDER BY name'),
      departments: await all(ctx.db, 'SELECT * FROM departments ORDER BY name'),
      schedules: (await all(ctx.db, 'SELECT * FROM schedules ORDER BY name')).map((s) => ({
        ...s,
        segments: segments.filter((g) => g.schedule_id === s.id).map(({ schedule_id: _id, ...g }) => g),
      })),
      holidays: await all(ctx.db, 'SELECT h.*, b.name AS branch_name FROM holidays h LEFT JOIN branches b ON b.id = h.branch_id ORDER BY date DESC LIMIT 200'),
      displays: !isSuper ? [] : await all(ctx.db, "SELECT d.id, d.name, d.status, d.branch_id, d.created_at, d.last_seen_at, d.pairing_expires_at, b.name AS branch_name FROM display_devices d JOIN branches b ON b.id = d.branch_id WHERE d.status != 'revoked' AND d.user_id IS NULL ORDER BY d.created_at DESC"),
    });
  });

  function branchFields(b: any, partial: boolean) {
    const out: Record<string, unknown> = {};
    const has = (k: string) => !partial || k in b;
    if (has('name')) out.name = str(b.name, 'name', { max: 100 });
    if (has('code')) {
      const code = str(b.code, 'code', { max: 20 }).toUpperCase();
      if (!/^[A-Z0-9_-]+$/.test(code)) throw new HttpError(400, 'invalid_input', 'Code may contain letters, digits, - and _', { field: 'code' });
      out.code = code;
    }
    if (has('timezone')) {
      const tz = str(b.timezone, 'timezone', { max: 64 });
      if (!isValidTimeZone(tz)) throw new HttpError(400, 'invalid_input', 'Unknown time zone', { field: 'timezone' });
      out.timezone = tz;
    }
    if ('address' in b) out.address = str(b.address, 'address', { max: 300, optional: true }) || null;
    for (const [k, lim] of [['latitude', 90], ['longitude', 180]] as const) {
      if (k in b) {
        if (b[k] === null || b[k] === '') out[k] = null;
        else if (typeof b[k] !== 'number' || Math.abs(b[k]) > lim) throw new HttpError(400, 'invalid_input', `${k} is invalid`, { field: k });
        else out[k] = b[k];
      }
    }
    if ('geofenceEnabled' in b) out.geofence_enabled = bool(b.geofenceEnabled, 'geofenceEnabled') ? 1 : 0;
    if ('geofenceRadiusM' in b) out.geofence_radius_m = intIn(b.geofenceRadiusM, 'geofenceRadiusM', 25, 10000);
    if ('qrSingleUse' in b) out.qr_single_use = bool(b.qrSingleUse, 'qrSingleUse') ? 1 : 0;
    if ('active' in b) out.active = bool(b.active, 'active') ? 1 : 0;
    return out;
  }

  r.post('/super/branches', async (req, res) => {
    const auth = getAuth(req);
    const f = branchFields(req.body ?? {}, false);
    if (await one(ctx.db, 'SELECT 1 FROM branches WHERE code = ?', f.code)) throw new HttpError(409, 'duplicate', 'A branch with this code exists.');
    const id = newId();
    const cols = ['id', 'created_at', ...Object.keys(f)];
    await run(ctx.db, `INSERT INTO branches (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, id, ctx.now(), ...(Object.values(f) as any[]));
    await audit(ctx, auth.actor, 'branch.created', { type: 'branch', id }, f);
    res.status(201).json({ id });
  });

  r.patch('/super/branches/:id', async (req, res) => {
    const auth = getAuth(req);
    const id = idParam(req.params.id);
    if (!await one(ctx.db, 'SELECT 1 FROM branches WHERE id = ?', id)) throw new HttpError(404, 'not_found', 'Not found.');
    const f = branchFields(req.body ?? {}, true);
    if (!Object.keys(f).length) throw new HttpError(400, 'no_change', 'Nothing to update.');
    if (f.code && await one(ctx.db, 'SELECT 1 FROM branches WHERE code = ? AND id != ?', f.code, id)) throw new HttpError(409, 'duplicate', 'A branch with this code exists.');
    await run(ctx.db, `UPDATE branches SET ${Object.keys(f).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...(Object.values(f) as any[]), id);
    await audit(ctx, auth.actor, 'branch.updated', { type: 'branch', id }, f);
    res.json({ ok: true });
  });

  r.post('/super/branches/:id/displays', async (req, res) => {
    const auth = getAuth(req);
    const id = idParam(req.params.id);
    if (!await one(ctx.db, 'SELECT 1 FROM branches WHERE id = ? AND active = 1', id)) throw new HttpError(404, 'not_found', 'Branch not found or inactive.');
    const name = str(req.body?.name, 'name', { max: 80 });
    res.status(201).json(await createDisplayPairing(ctx, id, name, auth.actor));
  });

  r.post('/super/displays/:id/revoke', async (req, res) => {
    const auth = getAuth(req);
    const id = idParam(req.params.id);
    await run(ctx.db, "UPDATE display_devices SET status = 'revoked', token_hash = NULL WHERE id = ?", id);
    // Outstanding codes from that screen stop working immediately.
    await run(ctx.db, 'UPDATE qr_tokens SET expires_at = LEAST(expires_at, ?) WHERE display_id = ?', ctx.now() - 1, id);
    await audit(ctx, auth.actor, 'display.revoked', { type: 'display', id });
    res.json({ ok: true });
  });

  /** Department code: 2-6 letters/digits, used as the employee-number prefix (OPS -> OPS-0001). */
  async function departmentCode(v: unknown, excludeId?: string): Promise<string> {
    const code = str(v, 'code', { max: 6 }).toUpperCase();
    if (!/^[A-Z0-9]{2,6}$/.test(code)) throw new HttpError(400, 'invalid_department_code', 'Use 2 to 6 letters or digits.', { field: 'code' });
    if (code === 'EMP') throw new HttpError(400, 'invalid_department_code', 'EMP is reserved for people without a department.', { field: 'code' });
    if (await one(ctx.db, 'SELECT 1 FROM departments WHERE code = ? AND id != ?', code, excludeId ?? '')) throw new HttpError(409, 'duplicate', 'Another department uses this code.');
    return code;
  }

  r.post('/super/departments', async (req, res) => {
    const auth = getAuth(req);
    const name = str(req.body?.name, 'name', { max: 100 });
    const code = await departmentCode(req.body?.code);
    if (await one(ctx.db, 'SELECT 1 FROM departments WHERE name = ?', name)) throw new HttpError(409, 'duplicate', 'This department exists.');
    const id = newId();
    await run(ctx.db, 'INSERT INTO departments (id, name, code, created_at) VALUES (?, ?, ?, ?)', id, name, code, ctx.now());
    await audit(ctx, auth.actor, 'department.created', { type: 'department', id }, { name, code });
    res.status(201).json({ id });
  });

  r.patch('/super/departments/:id', async (req, res) => {
    const auth = getAuth(req);
    const id = idParam(req.params.id);
    if (!await one(ctx.db, 'SELECT 1 FROM departments WHERE id = ?', id)) throw new HttpError(404, 'not_found', 'Not found.');
    const b = req.body ?? {};
    const name = 'name' in b ? str(b.name, 'name', { max: 100 }) : undefined;
    const code = 'code' in b ? await departmentCode(b.code, id) : undefined;
    const active = 'active' in b ? (bool(b.active, 'active') ? 1 : 0) : undefined;
    if (name !== undefined) await run(ctx.db, 'UPDATE departments SET name = ? WHERE id = ?', name, id);
    if (code !== undefined) await run(ctx.db, 'UPDATE departments SET code = ? WHERE id = ?', code, id);
    if (active !== undefined) await run(ctx.db, 'UPDATE departments SET active = ? WHERE id = ?', active, id);
    await audit(ctx, auth.actor, 'department.updated', { type: 'department', id }, { name, code, active });
    res.json({ ok: true });
  });

  function scheduleFields(b: any) {
    const name = str(b.name, 'name', { max: 100 });
    const grace = intIn(b.graceMinutes ?? 10, 'graceMinutes', 0, 120);
    const early = intIn(b.earlyClockInMinutes ?? 120, 'earlyClockInMinutes', 0, 480);
    const maxHours = intIn(b.maxShiftHours ?? 16, 'maxShiftHours', 2, 24);
    if (!Array.isArray(b.segments) || b.segments.length > 28) throw new HttpError(400, 'invalid_input', 'segments must be a list', { field: 'segments' });
    const segments = b.segments.map((s: any) => {
      const weekday = intIn(s?.weekday, 'weekday', 0, 6);
      if (!isHHMM(s?.start) || !isHHMM(s?.end) || s.start === s.end) throw new HttpError(400, 'invalid_input', 'Segment times must be HH:MM and differ', { field: 'segments' });
      return { weekday, start: s.start as string, end: s.end as string };
    });
    return { name, grace, early, maxHours, segments };
  }

  async function writeSegments(id: string, segments: { weekday: number; start: string; end: string }[]) {
    await run(ctx.db, 'DELETE FROM schedule_segments WHERE schedule_id = ?', id);
    for (const s of segments) {
      await run(ctx.db, 'INSERT INTO schedule_segments (id, schedule_id, weekday, start_time, end_time) VALUES (?, ?, ?, ?, ?)', newId(), id, s.weekday, s.start, s.end);
    }
  }

  r.post('/super/schedules', async (req, res) => {
    const auth = getAuth(req);
    const f = scheduleFields(req.body ?? {});
    if (await one(ctx.db, 'SELECT 1 FROM schedules WHERE name = ?', f.name)) throw new HttpError(409, 'duplicate', 'A schedule with this name exists.');
    const id = newId();
    await tx(ctx.db, async () => {
      await run(ctx.db, 'INSERT INTO schedules (id, name, grace_minutes, early_clock_in_minutes, max_shift_hours, created_at) VALUES (?, ?, ?, ?, ?, ?)', id, f.name, f.grace, f.early, f.maxHours, ctx.now());
      await writeSegments(id, f.segments);
    });
    await audit(ctx, auth.actor, 'schedule.created', { type: 'schedule', id }, f);
    res.status(201).json({ id });
  });

  r.put('/super/schedules/:id', async (req, res) => {
    const auth = getAuth(req);
    const id = idParam(req.params.id);
    const before = await one(ctx.db, 'SELECT * FROM schedules WHERE id = ?', id);
    if (!before) throw new HttpError(404, 'not_found', 'Not found.');
    const f = scheduleFields(req.body ?? {});
    await tx(ctx.db, async () => {
      await run(ctx.db, 'UPDATE schedules SET name = ?, grace_minutes = ?, early_clock_in_minutes = ?, max_shift_hours = ? WHERE id = ?', f.name, f.grace, f.early, f.maxHours, id);
      await writeSegments(id, f.segments);
    });
    await audit(ctx, auth.actor, 'schedule.updated', { type: 'schedule', id }, { ...f, previous: { grace: before.grace_minutes, early: before.early_clock_in_minutes, maxHours: before.max_shift_hours } });
    res.json({ ok: true });
  });

  r.post('/super/holidays', async (req, res) => {
    const auth = getAuth(req);
    if (!isDate(req.body?.date)) throw new HttpError(400, 'invalid_input', 'Date is invalid', { field: 'date' });
    // Optional "until" date marks a range (e.g. a 4-day Eid) in one step; days already marked are skipped.
    const until = req.body?.dateTo ? req.body.dateTo : req.body.date;
    if (!isDate(until) || until < req.body.date) throw new HttpError(400, 'invalid_input', 'The end date must be on or after the start date', { field: 'dateTo' });
    const days = dateRange(req.body.date, until, 32);
    if (days[days.length - 1] !== until) throw new HttpError(400, 'invalid_range', 'Mark at most 31 days at once.');
    const name = str(req.body?.name, 'name', { max: 100 });
    const branchId = await refExists(ctx, 'branches', req.body?.branchId);
    const created = await tx(ctx.db, async () => {
      const ids: string[] = [];
      for (const date of days) {
        if (await one(ctx.db, "SELECT 1 FROM holidays WHERE date = ? AND COALESCE(branch_id, '') = COALESCE(?, '')", date, branchId)) continue;
        const id = newId();
        await run(ctx.db, 'INSERT INTO holidays (id, date, name, branch_id, created_at) VALUES (?, ?, ?, ?, ?)', id, date, name, branchId, ctx.now());
        ids.push(id);
      }
      return ids;
    });
    if (!created.length) throw new HttpError(409, 'duplicate', 'These days are already holidays.');
    await audit(ctx, auth.actor, 'holiday.created', { type: 'holiday', id: created[0] }, { from: req.body.date, to: until, days: created.length, name, branchId });
    res.status(201).json({ id: created[0], ids: created });
  });

  r.delete('/super/holidays/:id', async (req, res) => {
    const auth = getAuth(req);
    const id = idParam(req.params.id);
    const h = await one(ctx.db, 'SELECT * FROM holidays WHERE id = ?', id);
    if (!h) throw new HttpError(404, 'not_found', 'Not found.');
    await run(ctx.db, 'DELETE FROM holidays WHERE id = ?', id);
    await audit(ctx, auth.actor, 'holiday.deleted', { type: 'holiday', id }, { date: h.date, name: h.name });
    res.json({ ok: true });
  });

  // ---------- Settings ----------

  r.get('/super/settings', async (_req, res) => {
    res.json({ settings: await getSettings(ctx) });
  });

  r.patch('/super/settings', recent, async (req, res) => {
    const auth = getAuth(req);
    const patch = validateSettingsPatch(req.body?.settings);
    const before = await getSettings(ctx);
    await saveSettings(ctx, patch, auth.user.id);
    const diff = Object.fromEntries(Object.keys(patch).map((k) => [k, { from: (before as any)[k], to: (patch as any)[k] }]));
    await audit(ctx, auth.actor, 'settings.updated', { type: 'settings', id: null }, diff);
    res.json({ settings: await getSettings(ctx) });
  });

  // ---------- Selfie retention & legal hold ----------

  r.post('/super/selfies/:id/legal-hold', async (req, res) => {
    const auth = getAuth(req);
    const id = idParam(req.params.id);
    const s = await one(ctx.db, 'SELECT * FROM selfies WHERE id = ?', id);
    if (!s || s.deleted_at) throw new HttpError(404, 'not_found', 'Photo not found or already deleted.');
    const hold = bool(req.body?.hold, 'hold');
    const why = reason(req.body?.reason);
    await run(ctx.db, 'UPDATE selfies SET legal_hold = ?, legal_hold_reason = ?, legal_hold_by = ? WHERE id = ?', hold ? 1 : 0, why, auth.user.id, id);
    await audit(ctx, auth.actor, hold ? 'selfie.legal_hold_set' : 'selfie.legal_hold_released', { type: 'selfie', id }, { reason: why, employeeId: s.user_id });
    res.json({ ok: true });
  });

  r.get('/super/selfies/held', async (_req, res) => {
    res.json({
      selfies: await all(ctx.db, 'SELECT s.id, s.created_at, s.legal_hold_reason, u.full_name, u.employee_number FROM selfies s JOIN users u ON u.id = s.user_id WHERE s.legal_hold = 1 AND s.deleted_at IS NULL ORDER BY s.created_at DESC'),
    });
  });

  r.post('/super/retention/run', async (req, res) => {
    const auth = getAuth(req);
    const result = await runRetention(ctx);
    await audit(ctx, auth.actor, 'selfie.retention_run_manual', { type: 'selfie', id: null }, result);
    res.json(result);
  });

  // ---------- Alerts & audit ----------

  r.post('/super/alerts/:id/ack', async (req, res) => {
    const auth = getAuth(req);
    const id = idParam(req.params.id);
    const note = str(req.body?.note, 'note', { min: 3, max: 500 });
    const r2 = await run(ctx.db, "UPDATE security_alerts SET status = 'acknowledged', acknowledged_by = ?, acknowledged_at = ?, ack_note = ? WHERE id = ? AND status = 'open'", auth.user.id, ctx.now(), note, id);
    if (!Number(r2.changes)) throw new HttpError(404, 'not_found', 'Alert not found or already acknowledged.');
    await audit(ctx, auth.actor, 'security.alert_acknowledged', { type: 'alert', id }, { note });
    res.json({ ok: true });
  });

  r.get('/super/audit', async (req, res) => {
    const where: string[] = [];
    const params: any[] = [];
    if (typeof req.query.action === 'string' && req.query.action) {
      where.push('a.action LIKE ?');
      params.push(`${req.query.action.slice(0, 60)}%`);
    }
    for (const [k, col] of [['actorId', 'a.actor_id'], ['targetId', 'a.target_id']] as const) {
      if (typeof req.query[k] === 'string' && req.query[k]) {
        where.push(`${col} = ?`);
        params.push(req.query[k]);
      }
    }
    if (typeof req.query.before === 'string' && /^\d+$/.test(req.query.before)) {
      where.push('a.id < ?');
      params.push(Number(req.query.before));
    }
    const rows = await all(
      ctx.db,
      `SELECT a.*, u.full_name AS actor_name FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY a.id DESC LIMIT 100`,
      ...params,
    );
    res.json({ entries: rows.map((e: Row) => ({ ...e, details: JSON.parse(e.details) })) });
  });

  return r;
}
