import { loadSchedule, segmentsOn, userTimeZone } from './attendance.ts';
import type { Ctx } from './context.ts';
import { all, one, type Row } from './db.ts';
import { getSettings, needsReviewSql } from './settings.ts';
import { addDays, dateRange, localDate } from './time.ts';

export type DayStatus = 'holiday' | 'off' | 'absent' | 'upcoming' | 'not_arrived' | 'present' | 'late' | 'incomplete' | 'in_progress';

export type ShiftView = {
  id: string;
  workDate: string;
  branchId: string | null;
  scheduledStart: number | null;
  scheduledEnd: number | null;
  clockIn: number | null;
  clockOut: number | null;
  originalClockIn: number | null;
  originalClockOut: number | null;
  adjusted: boolean;
  status: string;
  outsideSchedule: boolean;
  lateMinutes: number;
  earlyLeaveMinutes: number;
  workedMinutes: number;
  incomplete: boolean;
  inVerification: string | null;
  outVerification: string | null;
  inEventId: string | null;
  outEventId: string | null;
};

export type DayRecord = {
  date: string;
  status: DayStatus;
  scheduled: { start: number; end: number }[];
  shifts: ShiftView[];
  workedMinutes: number;
  lateMinutes: number;
};

export function shiftView(s: Row, events: Map<string, Row>, adjustedShiftIds: Set<string>): ShiftView {
  const inEv = s.clock_in_event_id ? events.get(s.clock_in_event_id) : undefined;
  const outEv = s.clock_out_event_id ? events.get(s.clock_out_event_id) : undefined;
  const worked =
    s.status !== 'void' && s.effective_in_at !== null && s.effective_out_at !== null && s.effective_out_at > s.effective_in_at
      ? Math.floor((s.effective_out_at - s.effective_in_at) / 60_000)
      : 0;
  return {
    id: s.id,
    workDate: s.work_date,
    branchId: s.branch_id,
    scheduledStart: s.segment_start_at,
    scheduledEnd: s.segment_end_at,
    clockIn: s.effective_in_at,
    clockOut: s.effective_out_at,
    originalClockIn: s.clock_in_at,
    originalClockOut: s.clock_out_at,
    adjusted: adjustedShiftIds.has(s.id),
    status: s.status,
    outsideSchedule: !!s.outside_schedule,
    lateMinutes: s.late_minutes,
    earlyLeaveMinutes: s.early_leave_minutes,
    workedMinutes: worked,
    incomplete: s.status !== 'void' && s.status !== 'open' && (s.effective_in_at === null || s.effective_out_at === null),
    inVerification: inEv?.verification_status ?? null,
    outVerification: outEv?.verification_status ?? null,
    inEventId: s.clock_in_event_id,
    outEventId: s.clock_out_event_id,
  };
}

export async function dailyRecords(ctx: Ctx, user: Row, from: string, to: string): Promise<DayRecord[]> {
  const settings = await getSettings(ctx);
  const tz = await userTimeZone(ctx, user, settings);
  const now = ctx.now();
  const shifts = await all(ctx.db, "SELECT * FROM shifts WHERE user_id = ? AND work_date BETWEEN ? AND ? AND status != 'void' ORDER BY effective_in_at, created_at", user.id, from, to);
  const events = new Map<string, Row>();
  if (shifts.length) {
    for (const e of await all(
      ctx.db,
      `SELECT id, verification_status FROM attendance_events WHERE user_id = ? AND shift_id IN (${shifts.map(() => '?').join(',')})`,
      user.id,
      ...shifts.map((s) => s.id),
    )) {
      events.set(e.id, e);
    }
  }
  const adjusted = new Set(
    (await all(ctx.db, 'SELECT DISTINCT shift_id FROM adjustments WHERE user_id = ?', user.id)).map((r) => r.shift_id as string),
  );
  const loaded = await loadSchedule(ctx, user.schedule_id);
  const createdDate = localDate(user.created_at, tz);
  const byDate = new Map<string, Row[]>();
  for (const s of shifts) {
    if (!byDate.has(s.work_date)) byDate.set(s.work_date, []);
    byDate.get(s.work_date)!.push(s);
  }
  const holidayDates = new Set(
    (await all(ctx.db, "SELECT date FROM holidays WHERE date BETWEEN ? AND ? AND (branch_id IS NULL OR branch_id = COALESCE(?, ''))", from, to, user.branch_id)).map(
      (r) => r.date as string,
    ),
  );

  return dateRange(from, to).map((date) => {
    // Segments that ended before the account existed are not expected attendance.
    const segs = (loaded && !holidayDates.has(date) ? segmentsOn(loaded.schedule, loaded.segments, date, tz) : []).filter((s) => s.endAt > user.created_at);
    const views = (byDate.get(date) ?? []).map((s) => shiftView(s, events, adjusted));
    const worked = views.reduce((a, v) => a + v.workedMinutes, 0);
    const late = views.reduce((a, v) => Math.max(a, v.lateMinutes), 0);
    let status: DayStatus;
    if (views.length) {
      if (views.some((v) => v.status === 'open')) status = 'in_progress';
      else if (views.some((v) => v.incomplete || v.status === 'missed_clock_out')) status = 'incomplete';
      else status = late > 0 ? 'late' : 'present';
    } else if (holidayDates.has(date)) status = 'holiday';
    else if (!segs.length || date < createdDate) status = 'off';
    else if (segs.every((s) => s.endAt < now)) status = 'absent';
    else if (segs[0].startAt + (loaded!.schedule.grace_minutes ?? 0) * 60_000 < now) status = 'not_arrived';
    else status = 'upcoming';
    return { date, status, scheduled: segs.map((s) => ({ start: s.startAt, end: s.endAt })), shifts: views, workedMinutes: worked, lateMinutes: late };
  });
}

export function summarize(days: DayRecord[]) {
  return {
    workedMinutes: days.reduce((a, d) => a + d.workedMinutes, 0),
    presentDays: days.filter((d) => ['present', 'late', 'incomplete', 'in_progress'].includes(d.status)).length,
    lateDays: days.filter((d) => d.lateMinutes > 0).length,
    lateMinutes: days.reduce((a, d) => a + d.lateMinutes, 0),
    absentDays: days.filter((d) => d.status === 'absent').length,
    incompleteShifts: days.reduce((a, d) => a + d.shifts.filter((s) => s.incomplete || s.status === 'missed_clock_out').length, 0),
  };
}

export async function dashboard(ctx: Ctx) {
  const settings = await getSettings(ctx);
  const today = localDate(ctx.now(), settings.org_timezone);
  const users = await all(
    ctx.db,
    `SELECT u.*, b.name AS branch_name, d.name AS department_name FROM users u
     LEFT JOIN branches b ON b.id = u.branch_id LEFT JOIN departments d ON d.id = u.department_id
     WHERE u.status = 'active' ORDER BY u.full_name`,
  );
  const expected: Row[] = [];
  const clockedIn: Row[] = [];
  const late: Row[] = [];
  const absent: Row[] = [];
  const notArrived: Row[] = [];
  for (const u of users) {
    const [day] = await dailyRecords(ctx, u, today, today);
    const brief = { id: u.id, fullName: u.full_name, employeeNumber: u.employee_number, branch: u.branch_name, department: u.department_name };
    if (day.scheduled.length) expected.push({ ...brief, scheduledStart: day.scheduled[0].start });
    const open = await one(ctx.db, "SELECT effective_in_at FROM shifts WHERE user_id = ? AND status = 'open'", u.id);
    if (open) clockedIn.push({ ...brief, since: open.effective_in_at });
    if (day.lateMinutes > 0) late.push({ ...brief, lateMinutes: day.lateMinutes });
    if (day.status === 'absent') absent.push(brief);
    if (day.status === 'not_arrived') notArrived.push({ ...brief, scheduledStart: day.scheduled[0]?.start });
  }
  const missingClockOut = (await all(
    ctx.db,
    `SELECT s.id AS shift_id, s.work_date, s.effective_in_at, s.status, s.segment_end_at, u.id, u.full_name, u.employee_number FROM shifts s
     JOIN users u ON u.id = s.user_id
     WHERE s.effective_out_at IS NULL AND s.effective_in_at IS NOT NULL AND s.work_date >= ?
       AND (s.status = 'missed_clock_out' OR (s.status = 'open' AND s.segment_end_at IS NOT NULL AND s.segment_end_at < ?))
     ORDER BY s.work_date DESC LIMIT 50`,
    addDays(today, -7),
    ctx.now(),
  )).map((r) => ({ id: r.id, fullName: r.full_name, employeeNumber: r.employee_number, shiftId: r.shift_id, workDate: r.work_date, clockIn: r.effective_in_at, status: r.status }));
  const pending = await one(ctx.db, `SELECT COUNT(*) AS n FROM attendance_events WHERE ${needsReviewSql(settings)}`);
  const openExceptions = await one(ctx.db, "SELECT COUNT(*) AS n FROM exception_requests WHERE status = 'open'");
  const corrections = await recentAdjustments(ctx, null, 8);
  const alerts = (await all(
    ctx.db,
    `SELECT a.id, a.type, a.severity, a.created_at, a.status, u.full_name FROM security_alerts a LEFT JOIN users u ON u.id = a.user_id
     WHERE a.status = 'open' ORDER BY a.created_at DESC LIMIT 8`,
  )).map((a) => ({ id: a.id, type: a.type, severity: a.severity, createdAt: a.created_at, userName: a.full_name }));
  return {
    date: today,
    counts: {
      expected: expected.length,
      clockedIn: clockedIn.length,
      late: late.length,
      absent: absent.length,
      notArrived: notArrived.length,
      missingClockOut: missingClockOut.length,
      pendingReviews: Number(pending?.n ?? 0),
      openExceptions: Number(openExceptions?.n ?? 0),
    },
    expected,
    clockedIn,
    late,
    absent,
    notArrived,
    missingClockOut,
    corrections,
    alerts,
  };
}

export async function recentAdjustments(ctx: Ctx, userId: string | null, limit = 50) {
  return (await all(
    ctx.db,
    `SELECT a.*, u.full_name AS employee_name, c.full_name AS created_by_name, s.work_date FROM adjustments a
     JOIN users u ON u.id = a.user_id JOIN users c ON c.id = a.created_by JOIN shifts s ON s.id = a.shift_id
     ${userId ? 'WHERE a.user_id = ?' : ''} ORDER BY a.created_at DESC LIMIT ${Math.min(Math.max(limit, 1), 500)}`,
    ...(userId ? [userId] : []),
  )).map((a) => ({
    id: a.id,
    shiftId: a.shift_id,
    workDate: a.work_date,
    userId: a.user_id,
    employeeName: a.employee_name,
    kind: a.kind,
    originalValue: a.original_value,
    adjustedValue: a.adjusted_value,
    reason: a.reason,
    exceptionRequestId: a.exception_request_id,
    createdBy: a.created_by,
    createdByName: a.created_by_name,
    createdAt: a.created_at,
  }));
}

/** Neutralizes spreadsheet formula injection in CSV cells. */
export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export async function attendanceCsv(ctx: Ctx, user: Row, days: DayRecord[]): Promise<string> {
  const tz = await userTimeZone(ctx, user, await getSettings(ctx));
  const fmt = (ms: number | null) => {
    if (ms === null) return '';
    const p = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit' });
    return p.format(new Date(ms));
  };
  const rows: unknown[][] = [
    ['employee_number', 'name', 'date', 'day_status', 'clock_in', 'clock_out', 'worked_minutes', 'late_minutes', 'early_leave_minutes', 'shift_status', 'adjusted', 'in_verification', 'out_verification'],
  ];
  for (const d of days) {
    if (!d.shifts.length) rows.push([user.employee_number, user.full_name, d.date, d.status, '', '', 0, 0, 0, '', '', '', '']);
    for (const s of d.shifts) {
      rows.push([
        user.employee_number,
        user.full_name,
        d.date,
        d.status,
        fmt(s.clockIn),
        fmt(s.clockOut),
        s.workedMinutes,
        s.lateMinutes,
        s.earlyLeaveMinutes,
        s.status,
        s.adjusted ? 'yes' : 'no',
        s.inVerification ?? '',
        s.outVerification ?? '',
      ]);
    }
  }
  return '﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
