import { Router, type Request } from 'express';
import { closeStaleShifts, userTimeZone } from './attendance.ts';
import { audit } from './audit.ts';
import type { Ctx } from './context.ts';
import { HttpError } from './context.ts';
import { newId } from './crypto.ts';
import { all, one, run, type Row } from './db.ts';
import { ATTENDANCE_ROLES, getAuth, oneOf, requireAuth, str } from './http.ts';
import { dailyRecords, summarize } from './reports.ts';
import { getSettings, needsReviewSql } from './settings.ts';
import { addDays, isDate, localDate, zonedToMs } from './time.ts';

export const REQUEST_CATEGORIES = ['missed_clock_out', 'forgot_scan', 'wrong_time', 'camera_problem', 'accessibility', 'device_replacement', 'other'] as const;

export async function parseRange(ctx: Ctx, req: Request, user: Row, defaultDays = 14, maxDays = 93): Promise<{ from: string; to: string }> {
  const tz = await userTimeZone(ctx, user, await getSettings(ctx));
  const today = localDate(ctx.now(), tz);
  const to = isDate(req.query.to) ? (req.query.to as string) : today;
  const from = isDate(req.query.from) ? (req.query.from as string) : addDays(to, -(defaultDays - 1));
  if (from > to) throw new HttpError(400, 'invalid_range', 'The start date must be before the end date.');
  if (addDays(from, maxDays) <= to) throw new HttpError(400, 'invalid_range', `Choose a range of at most ${maxDays} days.`);
  return { from, to };
}

export async function eventsFor(ctx: Ctx, userId: string, fromMs: number, toMs: number) {
  return (await all(
    ctx.db,
    `SELECT e.id, e.event_type, e.server_time, e.verification_status, e.risk_flags, e.exception_category, e.exception_note, e.selfie_id,
            e.shift_id, b.name AS branch_name, s.deleted_at AS selfie_deleted_at,
            (SELECT r.reason FROM reviews r WHERE r.event_id = e.id ORDER BY r.created_at DESC, r.seq DESC LIMIT 1) AS review_reason,
            (SELECT r.decision FROM reviews r WHERE r.event_id = e.id ORDER BY r.created_at DESC, r.seq DESC LIMIT 1) AS review_decision,
            (SELECT u.full_name FROM reviews r JOIN users u ON u.id = r.reviewer_id WHERE r.event_id = e.id ORDER BY r.created_at DESC, r.seq DESC LIMIT 1) AS reviewer_name,
            (SELECT r.created_at FROM reviews r WHERE r.event_id = e.id ORDER BY r.created_at DESC, r.seq DESC LIMIT 1) AS reviewed_at
     FROM attendance_events e JOIN branches b ON b.id = e.branch_id LEFT JOIN selfies s ON s.id = e.selfie_id
     WHERE e.user_id = ? AND e.server_time BETWEEN ? AND ? ORDER BY e.server_time DESC LIMIT 500`,
    userId,
    fromMs,
    toMs,
  )).map((e) => ({
    id: e.id,
    eventType: e.event_type,
    serverTime: e.server_time,
    verificationStatus: e.verification_status,
    riskFlags: JSON.parse(e.risk_flags),
    exceptionCategory: e.exception_category,
    exceptionNote: e.exception_note,
    hasSelfie: !!e.selfie_id && !e.selfie_deleted_at,
    selfieId: e.selfie_id && !e.selfie_deleted_at ? e.selfie_id : null,
    shiftId: e.shift_id,
    branchName: e.branch_name,
    review: e.review_decision ? { decision: e.review_decision, reason: e.review_reason, reviewerName: e.reviewer_name, at: e.reviewed_at } : null,
  }));
}

export async function exceptionsFor(ctx: Ctx, where: string, ...params: any[]) {
  return (await all(
    ctx.db,
    `SELECT x.*, u.full_name, u.employee_number, r.full_name AS resolver_name FROM exception_requests x
     JOIN users u ON u.id = x.user_id LEFT JOIN users r ON r.id = x.resolved_by ${where} ORDER BY x.created_at DESC LIMIT 200`,
    ...params,
  )).map((x) => ({
    id: x.id,
    userId: x.user_id,
    employeeName: x.full_name,
    employeeNumber: x.employee_number,
    category: x.category,
    workDate: x.work_date,
    shiftId: x.shift_id,
    eventId: x.event_id,
    message: x.message,
    status: x.status,
    resolutionReason: x.resolution_reason,
    resolverName: x.resolver_name,
    resolvedAt: x.resolved_at,
    createdAt: x.created_at,
  }));
}

export function meRoutes(ctx: Ctx): Router {
  const r = Router();
  r.use('/me/', requireAuth(ATTENDANCE_ROLES));

  r.get('/me/status', async (req, res) => {
    const { user } = getAuth(req);
    await closeStaleShifts(ctx, user.id);
    const settings = await getSettings(ctx);
    const tz = await userTimeZone(ctx, user, settings);
    const today = localDate(ctx.now(), tz);
    const open = await one(ctx.db, "SELECT s.*, b.name AS branch_name FROM shifts s LEFT JOIN branches b ON b.id = s.branch_id WHERE s.user_id = ? AND s.status = 'open'", user.id);
    const [day] = await dailyRecords(ctx, user, today, today);
    const last = await one(ctx.db, 'SELECT event_type, server_time, verification_status FROM attendance_events WHERE user_id = ? ORDER BY server_time DESC LIMIT 1', user.id);
    const branch = user.branch_id ? await one(ctx.db, 'SELECT name FROM branches WHERE id = ?', user.branch_id) : null;
    res.json({
      timezone: tz,
      today: day,
      status: open ? 'clocked_in' : 'clocked_out',
      openShift: open ? { since: open.effective_in_at, branchName: open.branch_name } : null,
      lastEvent: last ? { eventType: last.event_type, serverTime: last.server_time, verificationStatus: last.verification_status } : null,
      branchName: branch?.name ?? null,
      // Tells the app whether to ask for location (disclosed to the employee) when scanning.
      locationCheck: !!await one(ctx.db, 'SELECT 1 FROM branches WHERE geofence_enabled = 1 AND active = 1 AND latitude IS NOT NULL'),
      selfieExempt: !!user.selfie_exempt,
      pendingReviews: Number((await one(ctx.db, `SELECT COUNT(*) AS n FROM attendance_events WHERE user_id = ? AND ${needsReviewSql(settings)}`, user.id))?.n ?? 0),
    });
  });

  r.get('/me/attendance', async (req, res) => {
    const { user } = getAuth(req);
    const { from, to } = await parseRange(ctx, req, user);
    const days = await dailyRecords(ctx, user, from, to);
    res.json({ from, to, days: days.slice().reverse(), summary: summarize(days) });
  });

  r.get('/me/events', async (req, res) => {
    const { user } = getAuth(req);
    const { from, to } = await parseRange(ctx, req, user);
    const tz = await userTimeZone(ctx, user, await getSettings(ctx));
    const events = await eventsFor(ctx, user.id, zonedToMs(from, '00:00', tz), zonedToMs(addDays(to, 1), '00:00', tz));
    // Employees see their own review outcomes but never selfie ids or other people's data.
    res.json({ events: events.map(({ selfieId: _s, ...e }) => e) });
  });

  r.post('/me/notice-ack', async (req, res) => {
    const auth = getAuth(req);
    await run(ctx.db, 'UPDATE users SET notice_ack_at = ?, updated_at = ? WHERE id = ?', ctx.now(), ctx.now(), auth.user.id);
    await audit(ctx, auth.actor, 'privacy.notice_acknowledged', { type: 'user', id: auth.user.id });
    res.json({ ok: true });
  });

  r.post('/me/locale', async (req, res) => {
    const auth = getAuth(req);
    const locale = oneOf(req.body?.locale, 'locale', ['en', 'ar'] as const);
    await run(ctx.db, 'UPDATE users SET locale = ? WHERE id = ?', locale, auth.user.id);
    res.json({ ok: true });
  });

  r.get('/me/exceptions', async (req, res) => {
    const { user } = getAuth(req);
    res.json({ requests: await exceptionsFor(ctx, 'WHERE x.user_id = ?', user.id) });
  });

  r.post('/me/exceptions', async (req, res) => {
    const auth = getAuth(req);
    await ctx.limiter.enforce(`exreq:${auth.user.id}`, 10, 3600_000);
    const category = oneOf(req.body?.category, 'category', REQUEST_CATEGORIES);
    const message = str(req.body?.message, 'message', { min: 5, max: 1000 });
    const workDate = req.body?.workDate ? (isDate(req.body.workDate) ? req.body.workDate : null) : null;
    if (req.body?.workDate && !workDate) throw new HttpError(400, 'invalid_input', 'Date is invalid', { field: 'workDate' });
    let shiftId: string | null = null;
    if (req.body?.shiftId) {
      const shift = await one(ctx.db, 'SELECT id FROM shifts WHERE id = ? AND user_id = ?', String(req.body.shiftId), auth.user.id);
      if (!shift) throw new HttpError(404, 'not_found', 'Shift not found.');
      shiftId = shift.id;
    }
    const id = newId();
    await run(
      ctx.db,
      "INSERT INTO exception_requests (id, user_id, category, work_date, shift_id, message, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'open', ?)",
      id,
      auth.user.id,
      category,
      workDate,
      shiftId,
      message,
      ctx.now(),
    );
    await audit(ctx, auth.actor, 'exception.requested', { type: 'exception_request', id }, { category });
    res.status(201).json({ id });
  });

  r.get('/me/devices', async (req, res) => {
    const { user, session } = getAuth(req);
    const devices = await all(ctx.db, "SELECT id, label, status, first_seen_at, last_seen_at FROM devices WHERE user_id = ? AND status != 'revoked' ORDER BY last_seen_at DESC", user.id);
    res.json({ devices: devices.map((d) => ({ ...d, current: d.id === session.device_id })) });
  });

  return r;
}

