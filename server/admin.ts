import { Router } from 'express';
import { userTimeZone } from './attendance.ts';
import { canManage, createUserHandler, deleteUserHandler, resetPasswordHandler } from './accounts.ts';
import { audit } from './audit.ts';
import type { Ctx } from './context.ts';
import { HttpError } from './context.ts';
import { newId } from './crypto.ts';
import { all, one, run, tx, type Row } from './db.ts';
import { ADMIN_ROLES, getAuth, idParam, noStore, oneOf, reason, requireAuth, requireRecentAuth, type Auth } from './http.ts';
import { eventsFor, exceptionsFor, parseRange } from './me.ts';
import { attendanceCsv, csvCell, dailyRecords, dashboard, recentAdjustments, summarize } from './reports.ts';
import { readSelfie } from './selfies.ts';
import { getSettings, needsReviewSql } from './settings.ts';
import { addDays, isDate, localDate, zonedToMs } from './time.ts';

export function userSummary(u: Row) {
  return {
    id: u.id,
    employeeNumber: u.employee_number,
    email: u.email,
    fullName: u.full_name,
    role: u.role,
    status: u.status,
    branchId: u.branch_id,
    branchName: u.branch_name ?? null,
    departmentId: u.department_id,
    departmentName: u.department_name ?? null,
    scheduleId: u.schedule_id,
    scheduleName: u.schedule_name ?? null,
    canReviewSelfies: !!u.can_review_selfies,
    selfieExempt: !!u.selfie_exempt,
    selfieExemptReason: u.selfie_exempt_reason,
    mfaEnabled: !!u.totp_enabled,
    createdAt: u.created_at,
  };
}

const USER_SELECT = `SELECT u.*, b.name AS branch_name, d.name AS department_name, s.name AS schedule_name FROM users u
  LEFT JOIN branches b ON b.id = u.branch_id LEFT JOIN departments d ON d.id = u.department_id LEFT JOIN schedules s ON s.id = u.schedule_id`;

/** Admins may act on employees and admins; only Super Admins may see or act on Super Admin accounts. */
export async function loadTargetUser(ctx: Ctx, auth: Auth, id: string): Promise<Row> {
  const u = await one(ctx.db, `${USER_SELECT} WHERE u.id = ?`, idParam(id));
  if (!u || (u.role === 'super_admin' && auth.user.role !== 'super_admin')) throw new HttpError(404, 'not_found', 'Not found.');
  return u;
}

function canViewSelfies(user: Row): boolean {
  return user.role === 'super_admin' || (user.role === 'admin' && !!user.can_review_selfies);
}

function parseTime(v: unknown, field: string): number {
  const t = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
  if (!Number.isFinite(t)) throw new HttpError(400, 'invalid_input', `${field} is not a valid time`, { field });
  return Math.floor(t / 60_000) * 60_000;
}

export function adminRoutes(ctx: Ctx): Router {
  const r = Router();
  r.use('/admin', noStore, requireAuth(ADMIN_ROLES));

  r.get('/admin/dashboard', async (_req, res) => {
    res.json(await dashboard(ctx));
  });

  // Live attendance feed: every scan of a day with name, time and (for authorised reviewers) photo.
  r.get('/admin/feed', async (req, res) => {
    const auth = getAuth(req);
    const settings = await getSettings(ctx);
    const tz = settings.org_timezone;
    const date = isDate(req.query.date) ? (req.query.date as string) : localDate(ctx.now(), tz);
    const from = zonedToMs(date, '00:00', tz);
    const to = zonedToMs(addDays(date, 1), '00:00', tz);
    const after = typeof req.query.after === 'string' && /^\d+$/.test(req.query.after) ? Number(req.query.after) : 0;
    const allowed = canViewSelfies(auth.user);
    const rows = await all(
      ctx.db,
      `SELECT e.id, e.user_id, e.event_type, e.server_time, e.verification_status, e.risk_flags, e.exception_category, e.exception_note,
              e.selfie_id, s.deleted_at AS selfie_deleted_at, u.full_name, u.employee_number, u.role, b.name AS branch_name, d.name AS department_name,
              sh.late_minutes, sh.early_leave_minutes, sh.clock_in_event_id, sh.clock_out_event_id
       FROM attendance_events e JOIN users u ON u.id = e.user_id JOIN branches b ON b.id = e.branch_id
       LEFT JOIN departments d ON d.id = u.department_id LEFT JOIN selfies s ON s.id = e.selfie_id LEFT JOIN shifts sh ON sh.id = e.shift_id
       WHERE e.server_time >= ? AND e.server_time < ? AND e.server_time > ?
       ${auth.user.role === 'super_admin' ? '' : "AND u.role != 'super_admin'"}
       ORDER BY e.server_time DESC LIMIT 300`,
      from,
      to,
      after,
    );
    res.json({
      date,
      canViewSelfies: allowed,
      reviewPolicy: settings.scan_review_policy,
      items: rows.map((e) => ({
        id: e.id,
        userId: e.user_id,
        employeeName: e.full_name,
        employeeNumber: e.employee_number,
        department: e.department_name,
        branchName: e.branch_name,
        eventType: e.event_type,
        serverTime: e.server_time,
        verificationStatus: e.verification_status,
        riskFlags: JSON.parse(e.risk_flags),
        exceptionCategory: e.exception_category,
        exceptionNote: e.exception_note,
        hasSelfie: !!e.selfie_id && !e.selfie_deleted_at,
        selfieId: allowed && e.selfie_id && !e.selfie_deleted_at ? e.selfie_id : null,
        isOwn: e.user_id === auth.user.id,
        // Lateness belongs to the clock-in that opened the shift; early leave to its clock-out.
        lateMinutes: e.id === e.clock_in_event_id ? (e.late_minutes ?? 0) : 0,
        earlyLeaveMinutes: e.id === e.clock_out_event_id ? (e.early_leave_minutes ?? 0) : 0,
      })),
    });
  });

  r.get('/admin/lookups', async (_req, res) => {
    res.json({
      branches: await all(ctx.db, 'SELECT id, name, code, active FROM branches ORDER BY name'),
      departments: await all(ctx.db, 'SELECT id, name, active FROM departments ORDER BY name'),
      schedules: await all(ctx.db, 'SELECT id, name, active FROM schedules ORDER BY name'),
    });
  });

  r.get('/admin/users', async (req, res) => {
    const auth = getAuth(req);
    const where: string[] = [];
    const params: any[] = [];
    if (auth.user.role !== 'super_admin') where.push("u.role != 'super_admin'");
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    if (q) {
      where.push('(u.full_name ILIKE ? OR u.email ILIKE ? OR u.employee_number ILIKE ?)');
      const like = `%${q.replace(/[%_]/g, (m) => '\\' + m)}%`;
      params.push(like, like, like);
    }
    for (const [key, col] of [['status', 'u.status'], ['role', 'u.role'], ['branchId', 'u.branch_id'], ['departmentId', 'u.department_id']] as const) {
      const v = req.query[key];
      if (typeof v === 'string' && v) {
        where.push(`${col} = ?`);
        params.push(v);
      }
    }
    const sql = `${USER_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ').replace(/LIKE \?/g, "LIKE ? ESCAPE '\\'") : ''} ORDER BY u.full_name LIMIT 500`;
    res.json({ users: (await all(ctx.db, sql, ...params)).map(userSummary) });
  });

  // Admins onboard employees; the shared handler enforces which roles each caller may create.
  r.post('/admin/users', requireRecentAuth(ctx), createUserHandler(ctx));
  // Admins manage employees only; Super Admins anyone but themselves (see canManage).
  r.post('/admin/users/:id/reset-password', requireRecentAuth(ctx), resetPasswordHandler(ctx));
  r.post('/admin/users/:id/delete', requireRecentAuth(ctx), deleteUserHandler(ctx));

  // Devices: an employee can only scan from an approved device (device_policy 'enforce').
  r.get('/admin/users/:id/devices', async (req, res) => {
    const auth = getAuth(req);
    const u = await loadTargetUser(ctx, auth, String(req.params.id));
    res.json({
      canManage: canManage(auth.user, u),
      devices: await all(ctx.db, "SELECT id, label, status, first_seen_at, last_seen_at, decided_at FROM devices WHERE user_id = ? AND status != 'revoked' ORDER BY last_seen_at DESC", u.id),
    });
  });

  r.post('/admin/devices/:id/:action', async (req, res) => {
    const auth = getAuth(req);
    const action = oneOf(req.params.action, 'action', ['trust', 'revoke'] as const);
    const d = await one(ctx.db, 'SELECT * FROM devices WHERE id = ?', idParam(req.params.id));
    if (!d) throw new HttpError(404, 'not_found', 'Not found.');
    const owner = await loadTargetUser(ctx, auth, d.user_id);
    if (!canManage(auth.user, owner)) throw new HttpError(403, 'cannot_manage_user', 'You can only manage employee accounts, and not your own.');
    const why = reason(req.body?.reason);
    await tx(ctx.db, async () => {
      await run(ctx.db, 'UPDATE devices SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?', action === 'trust' ? 'trusted' : 'revoked', auth.user.id, ctx.now(), d.id);
      // Removing a device signs it out at once.
      if (action === 'revoke') await run(ctx.db, "UPDATE sessions SET revoked_at = ?, revoked_reason = 'device_revoked' WHERE device_id = ? AND revoked_at IS NULL", ctx.now(), d.id);
    });
    await audit(ctx, auth.actor, action === 'trust' ? 'device.trusted' : 'device.revoked', { type: 'device', id: d.id }, { userId: d.user_id, reason: why });
    res.json({ ok: true });
  });

  r.get('/admin/users/:id', async (req, res) => {
    const auth = getAuth(req);
    const u = await loadTargetUser(ctx, auth, String(req.params.id));
    const { from, to } = await parseRange(ctx, req, u, 30);
    const days = await dailyRecords(ctx, u, from, to);
    res.json({ user: userSummary(u), from, to, summary: summarize(days) });
  });

  r.get('/admin/users/:id/attendance', async (req, res) => {
    const auth = getAuth(req);
    const u = await loadTargetUser(ctx, auth, String(req.params.id));
    const { from, to } = await parseRange(ctx, req, u, 30);
    const days = await dailyRecords(ctx, u, from, to);
    res.json({ from, to, days: days.slice().reverse(), summary: summarize(days) });
  });

  r.get('/admin/users/:id/events', async (req, res) => {
    const auth = getAuth(req);
    const u = await loadTargetUser(ctx, auth, String(req.params.id));
    const { from, to } = await parseRange(ctx, req, u, 30);
    const tz = await userTimeZone(ctx, u, await getSettings(ctx));
    const events = await eventsFor(ctx, u.id, zonedToMs(from, '00:00', tz), zonedToMs(addDays(to, 1), '00:00', tz));
    const allowed = canViewSelfies(auth.user);
    res.json({ events: events.map((e) => ({ ...e, selfieId: allowed ? e.selfieId : null })) });
  });

  r.get('/admin/users/:id/exceptions', async (req, res) => {
    const auth = getAuth(req);
    const u = await loadTargetUser(ctx, auth, String(req.params.id));
    res.json({ requests: await exceptionsFor(ctx, 'WHERE x.user_id = ?', u.id) });
  });

  r.get('/admin/users/:id/adjustments', async (req, res) => {
    const auth = getAuth(req);
    const u = await loadTargetUser(ctx, auth, String(req.params.id));
    res.json({ adjustments: await recentAdjustments(ctx, u.id, 200) });
  });

  r.get('/admin/users/:id/export.csv', async (req, res) => {
    const auth = getAuth(req);
    const u = await loadTargetUser(ctx, auth, String(req.params.id));
    const { from, to } = await parseRange(ctx, req, u, 30, 370);
    const csv = await attendanceCsv(ctx, u, await dailyRecords(ctx, u, from, to));
    await audit(ctx, auth.actor, 'report.exported', { type: 'user', id: u.id }, { from, to });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="attendance-${u.employee_number.replace(/[^A-Za-z0-9_-]/g, '')}-${from}-${to}.csv"`);
    res.send(csv);
  });

  r.get('/admin/export.csv', async (req, res) => {
    const auth = getAuth(req);
    const tz = (await getSettings(ctx)).org_timezone;
    const { from, to } = await parseRange(ctx, req, { branch_id: null } as Row, 30, 93);
    const users = await all(ctx.db, `SELECT * FROM users WHERE status = 'active' ${auth.user.role === 'super_admin' ? '' : "AND role != 'super_admin'"} ORDER BY full_name`);
    const header = ['employee_number', 'name', 'present_days', 'late_days', 'late_minutes', 'absent_days', 'incomplete_shifts', 'worked_hours'];
    const lines = [header.join(',')];
    for (const u of users) {
      const s = summarize(await dailyRecords(ctx, u, from, to));
      lines.push([u.employee_number, u.full_name, s.presentDays, s.lateDays, s.lateMinutes, s.absentDays, s.incompleteShifts, (s.workedMinutes / 60).toFixed(2)].map(csvCell).join(','));
    }
    await audit(ctx, auth.actor, 'report.exported_summary', { type: 'report', id: null }, { from, to, timezone: tz });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="attendance-summary-${from}-${to}.csv"`);
    res.send('﻿' + lines.join('\r\n') + '\r\n');
  });

  // ---------- Review queue ----------

  r.get('/admin/reviews', async (req, res) => {
    const auth = getAuth(req);
    const status = req.query.status === 'all' ? 'all' : 'pending';
    const rows = await all(
      ctx.db,
      `SELECT e.*, u.full_name, u.employee_number, u.role, b.name AS branch_name, s.deleted_at AS selfie_deleted_at, ss.location_status, ss.distance_m
       FROM attendance_events e JOIN users u ON u.id = e.user_id JOIN branches b ON b.id = e.branch_id
       JOIN scan_sessions ss ON ss.id = e.scan_session_id LEFT JOIN selfies s ON s.id = e.selfie_id
       WHERE ${status === 'pending' ? needsReviewSql(await getSettings(ctx), 'e') : 'e.reviewed_at IS NOT NULL'}
       ${auth.user.role === 'super_admin' ? '' : "AND u.role != 'super_admin'"}
       ORDER BY e.server_time ${status === 'pending' ? 'ASC' : 'DESC'} LIMIT 200`,
    );
    const allowed = canViewSelfies(auth.user);
    res.json({
      canViewSelfies: allowed,
      reviewPolicy: (await getSettings(ctx)).scan_review_policy,
      items: rows.map((e) => ({
        id: e.id,
        userId: e.user_id,
        employeeName: e.full_name,
        employeeNumber: e.employee_number,
        eventType: e.event_type,
        serverTime: e.server_time,
        branchName: e.branch_name,
        verificationStatus: e.verification_status,
        riskFlags: JSON.parse(e.risk_flags),
        exceptionCategory: e.exception_category,
        exceptionNote: e.exception_note,
        locationStatus: e.location_status,
        distanceM: e.distance_m,
        hasSelfie: !!e.selfie_id && !e.selfie_deleted_at,
        selfieId: allowed && e.selfie_id && !e.selfie_deleted_at ? e.selfie_id : null,
        isOwn: e.user_id === auth.user.id,
      })),
    });
  });

  r.post('/admin/events/:id/review', async (req, res) => {
    const auth = getAuth(req);
    const event = await one(ctx.db, 'SELECT e.*, u.role AS user_role FROM attendance_events e JOIN users u ON u.id = e.user_id WHERE e.id = ?', idParam(req.params.id));
    if (!event || (event.user_role === 'super_admin' && auth.user.role !== 'super_admin')) throw new HttpError(404, 'not_found', 'Not found.');
    if (event.user_id === auth.user.id) throw new HttpError(403, 'self_review', 'You cannot review your own attendance.');
    const decision = oneOf(req.body?.decision, 'decision', ['approved', 'rejected'] as const);
    // A reason is required to reject, to approve an exception, or to change an earlier decision.
    const needsReason = decision === 'rejected' || event.verification_status === 'exception' || event.reviewed_at !== null;
    const why = needsReason ? reason(req.body?.reason) : typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 1000) || null : null;
    if (event.verification_status === decision) throw new HttpError(409, 'no_change', 'The scan already has this status.');
    await tx(ctx.db, async () => {
      await run(
        ctx.db,
        'INSERT INTO reviews (id, event_id, reviewer_id, decision, previous_status, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        newId(),
        event.id,
        auth.user.id,
        decision,
        event.verification_status,
        why,
        ctx.now(),
      );
      await run(ctx.db, 'UPDATE attendance_events SET verification_status = ?, reviewed_at = ? WHERE id = ?', decision, ctx.now(), event.id);
      const shift = (await one(ctx.db, 'SELECT * FROM shifts WHERE id = ?', event.shift_id))!;
      const field = event.event_type === 'clock_in' ? 'in' : 'out';
      const adjustedKind = field === 'in' ? 'set_clock_in' : 'set_clock_out';
      const hasAdjustment = await one(ctx.db, 'SELECT 1 FROM adjustments WHERE shift_id = ? AND kind = ?', shift.id, adjustedKind);
      if (!hasAdjustment) {
        // A rejected scan no longer counts toward hours; approving restores the original server time.
        const value = decision === 'rejected' ? null : event.server_time;
        await run(ctx.db, `UPDATE shifts SET effective_${field}_at = ?, updated_at = ? WHERE id = ?`, value, ctx.now(), shift.id);
        if (decision === 'rejected' && field === 'in' && shift.status === 'open') {
          await run(ctx.db, "UPDATE shifts SET status = 'closed', updated_at = ? WHERE id = ?", ctx.now(), shift.id);
        }
      }
    });
    await audit(ctx, auth.actor, `review.${decision}`, { type: 'event', id: event.id }, { previousStatus: event.verification_status, reason: why, employeeId: event.user_id });
    res.json({ ok: true });
  });

  r.get('/admin/selfies/:id', async (req, res) => {
    const auth = getAuth(req);
    if (!canViewSelfies(auth.user)) {
      await audit(ctx, auth.actor, 'selfie.view_denied', { type: 'selfie', id: String(req.params.id).slice(0, 64) });
      throw new HttpError(403, 'forbidden', 'You are not an authorized photo reviewer.');
    }
    // The attendance feed shows photos inline, so allow a page full of thumbnails per minute.
    await ctx.limiter.enforce(`selfie-view:${auth.user.id}`, 600, 60_000);
    const selfie = await one(ctx.db, 'SELECT s.*, u.role FROM selfies s JOIN users u ON u.id = s.user_id WHERE s.id = ?', idParam(req.params.id));
    if (!selfie || (selfie.role === 'super_admin' && auth.user.role !== 'super_admin')) throw new HttpError(404, 'not_found', 'Not found.');
    const jpeg = await readSelfie(ctx, selfie.id);
    await audit(ctx, auth.actor, 'selfie.viewed', { type: 'selfie', id: selfie.id }, { employeeId: selfie.user_id, scanSessionId: selfie.scan_session_id });
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Cache-Control', 'no-store, private');
    res.send(jpeg);
  });

  // ---------- Exception requests ----------

  r.get('/admin/exceptions', async (req, res) => {
    const auth = getAuth(req);
    const status = req.query.status === 'all' ? null : 'open';
    const roleFilter = auth.user.role === 'super_admin' ? '' : "u.role != 'super_admin'";
    const conds = [status ? "x.status = 'open'" : '', roleFilter].filter(Boolean);
    res.json({ requests: await exceptionsFor(ctx, conds.length ? 'WHERE ' + conds.join(' AND ') : '') });
  });

  r.post('/admin/exceptions/:id/resolve', async (req, res) => {
    const auth = getAuth(req);
    const x = await one(ctx.db, 'SELECT x.*, u.role AS user_role FROM exception_requests x JOIN users u ON u.id = x.user_id WHERE x.id = ?', idParam(req.params.id));
    if (!x || (x.user_role === 'super_admin' && auth.user.role !== 'super_admin')) throw new HttpError(404, 'not_found', 'Not found.');
    if (x.user_id === auth.user.id) throw new HttpError(403, 'self_review', 'You cannot resolve your own request.');
    if (x.status !== 'open') throw new HttpError(409, 'already_resolved', 'This request was already resolved.');
    const decision = oneOf(req.body?.decision, 'decision', ['approved', 'rejected'] as const);
    const why = reason(req.body?.reason);
    await run(ctx.db, 'UPDATE exception_requests SET status = ?, resolution_reason = ?, resolved_by = ?, resolved_at = ? WHERE id = ?', decision, why, auth.user.id, ctx.now(), x.id);
    await audit(ctx, auth.actor, `exception.${decision}`, { type: 'exception_request', id: x.id }, { reason: why, employeeId: x.user_id, category: x.category });
    res.json({ ok: true });
  });

  // ---------- Corrections (documented adjustments) ----------

  r.get('/admin/adjustments', async (req, res) => {
    const auth = getAuth(req);
    const rows = await recentAdjustments(ctx, null, 200);
    if (auth.user.role === 'super_admin') return void res.json({ adjustments: rows });
    // Admins never see corrections made to Super Admin accounts.
    const supers = new Set((await all(ctx.db, "SELECT id FROM users WHERE role = 'super_admin'")).map((u) => u.id as string));
    res.json({ adjustments: rows.filter((a) => !supers.has(a.userId)) });
  });

  r.post('/admin/adjustments', async (req, res) => {
    const auth = getAuth(req);
    await ctx.limiter.enforce(`adjust:${auth.user.id}`, 60, 60_000);
    const kind = oneOf(req.body?.kind, 'kind', ['set_clock_in', 'set_clock_out', 'add_shift', 'void_shift'] as const);
    const why = reason(req.body?.reason);
    const now = ctx.now();
    let exceptionRequestId: string | null = null;
    if (req.body?.exceptionRequestId) {
      const x = await one(ctx.db, 'SELECT id, user_id FROM exception_requests WHERE id = ?', idParam(req.body.exceptionRequestId));
      if (!x) throw new HttpError(404, 'not_found', 'Request not found.');
      exceptionRequestId = x.id;
    }

    const result = await tx(ctx.db, async () => {
      const write = async (shiftId: string, userId: string, k: string, original: number | null, adjusted: number | null) => {
        const id = newId();
        await run(
          ctx.db,
          'INSERT INTO adjustments (id, shift_id, user_id, kind, original_value, adjusted_value, reason, exception_request_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          id,
          shiftId,
          userId,
          k,
          original,
          adjusted,
          why,
          exceptionRequestId,
          auth.user.id,
          now,
        );
        await audit(ctx, auth.actor, 'attendance.adjusted', { type: 'shift', id: shiftId }, { adjustmentId: id, kind: k, originalValue: original, adjustedValue: adjusted, reason: why, employeeId: userId });
        return id;
      };

      if (kind === 'add_shift') {
        const target = await loadTargetUser(ctx, auth, String(req.body?.userId ?? ''));
        if (target.id === auth.user.id) throw new HttpError(403, 'self_adjust', 'You cannot correct your own attendance.');
        const workDate = req.body?.workDate;
        if (!isDate(workDate)) throw new HttpError(400, 'invalid_input', 'Work date is invalid', { field: 'workDate' });
        const inAt = parseTime(req.body?.clockIn, 'clockIn');
        const outAt = parseTime(req.body?.clockOut, 'clockOut');
        await validateTimes(ctx, target, workDate, inAt, outAt);
        const shiftId = newId();
        await run(
          ctx.db,
          `INSERT INTO shifts (id, user_id, branch_id, work_date, schedule_id, effective_in_at, effective_out_at, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'closed', ?, ?)`,
          shiftId,
          target.id,
          target.branch_id,
          workDate,
          target.schedule_id,
          inAt,
          outAt,
          now,
          now,
        );
        await write(shiftId, target.id, 'add_shift', null, inAt);
        await write(shiftId, target.id, 'set_clock_out', null, outAt);
        return { shiftId };
      }

      const shift = await one(ctx.db, 'SELECT * FROM shifts WHERE id = ?', idParam(req.body?.shiftId));
      if (!shift) throw new HttpError(404, 'not_found', 'Shift not found.');
      const target = await loadTargetUser(ctx, auth, shift.user_id);
      if (target.id === auth.user.id) throw new HttpError(403, 'self_adjust', 'You cannot correct your own attendance.');
      if (shift.status === 'void') throw new HttpError(409, 'shift_void', 'This shift was voided.');

      if (kind === 'void_shift') {
        await run(ctx.db, "UPDATE shifts SET status = 'void', updated_at = ? WHERE id = ?", now, shift.id);
        await write(shift.id, target.id, 'void_shift', shift.effective_in_at, null);
        return { shiftId: shift.id };
      }
      const value = parseTime(req.body?.value, 'value');
      if (kind === 'set_clock_in') {
        await validateTimes(ctx, target, shift.work_date, value, shift.effective_out_at);
        await run(ctx.db, 'UPDATE shifts SET effective_in_at = ?, updated_at = ? WHERE id = ?', value, now, shift.id);
        await write(shift.id, target.id, 'set_clock_in', shift.effective_in_at, value);
      } else {
        await validateTimes(ctx, target, shift.work_date, shift.effective_in_at, value);
        // Setting a clock-out closes an open or missed shift.
        await run(ctx.db, "UPDATE shifts SET effective_out_at = ?, status = CASE WHEN status IN ('open', 'missed_clock_out') THEN 'closed' ELSE status END, updated_at = ? WHERE id = ?", value, now, shift.id);
        await write(shift.id, target.id, 'set_clock_out', shift.effective_out_at, value);
      }
      return { shiftId: shift.id };
    });
    res.status(201).json(result);
  });

  // ---------- Security alerts (read for admins; acknowledgement is Super Admin only) ----------

  r.get('/admin/alerts', async (req, res) => {
    const auth = getAuth(req);
    const status = req.query.status === 'all' ? null : 'open';
    const rows = (await all(
      ctx.db,
      `SELECT a.*, u.full_name, u.role, k.full_name AS ack_name FROM security_alerts a LEFT JOIN users u ON u.id = a.user_id LEFT JOIN users k ON k.id = a.acknowledged_by
       ${status ? "WHERE a.status = 'open'" : ''} ORDER BY a.created_at DESC LIMIT 200`,
    )).filter((a) => auth.user.role === 'super_admin' || a.role !== 'super_admin');
    res.json({
      alerts: rows.map((a) => ({
        id: a.id,
        type: a.type,
        severity: a.severity,
        userId: a.user_id,
        userName: a.full_name,
        details: JSON.parse(a.details),
        status: a.status,
        createdAt: a.created_at,
        acknowledgedByName: a.ack_name,
        acknowledgedAt: a.acknowledged_at,
        ackNote: a.ack_note,
      })),
    });
  });

  return r;
}

async function validateTimes(ctx: Ctx, user: Row, workDate: string, inAt: number | null, outAt: number | null) {
  const tz = await userTimeZone(ctx, user, await getSettings(ctx));
  const lo = zonedToMs(addDays(workDate, -1), '00:00', tz);
  const hi = zonedToMs(addDays(workDate, 2), '00:00', tz);
  for (const v of [inAt, outAt]) {
    if (v === null) continue;
    if (v < lo || v > hi) throw new HttpError(400, 'time_out_of_range', 'The time must be within a day of the work date.');
    if (v > ctx.now()) throw new HttpError(400, 'time_in_future', 'The time cannot be in the future.');
  }
  if (inAt !== null && outAt !== null && outAt <= inAt) throw new HttpError(400, 'invalid_order', 'Clock-out must be after clock-in.');
  if (inAt !== null && outAt !== null && outAt - inAt > 24 * 3600_000) throw new HttpError(400, 'shift_too_long', 'A shift cannot be longer than 24 hours.');
}

