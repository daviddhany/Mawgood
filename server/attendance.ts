/**
 * Attendance rules (all times come from the server clock):
 *
 * 1. Event type is decided by the server, never the client. If the employee has an OPEN shift
 *    the next accepted scan is a clock-out; otherwise it is a clock-in that opens a new shift.
 * 2. Repeated scans: a scan within `min_event_interval_minutes` of the employee's previous
 *    accepted event is rejected as a repeat (nothing is recorded).
 * 3. Missed clock-out: an open shift older than the schedule's `max_shift_hours` (default 16)
 *    is closed as `missed_clock_out`. Its hours are not counted until an Admin adds a documented
 *    adjustment. The next scan is then a fresh clock-in.
 * 4. Schedule matching: a clock-in is matched to a scheduled segment whose window
 *    [start - early_clock_in_minutes, end] contains the scan time. Yesterday's, today's and
 *    tomorrow's segments are considered, so an overnight segment (end <= start, e.g. 22:00-06:00)
 *    belongs to the work date on which it STARTS, and its clock-out may fall on the next day.
 * 5. Scans outside any scheduled window follow `outside_schedule_policy`: allow (recorded),
 *    flag (recorded + sent to review) or reject. Employees without a schedule are flexible.
 * 6. Multiple shifts per day are allowed (e.g. split shifts or a break): after a clock-out the
 *    next scan opens another shift. Lateness only counts on the first shift of a segment.
 * 7. Lateness = minutes after segment start, when clock-in is later than start + grace.
 *    Early leave = minutes before segment end, when clock-out is earlier than end - grace.
 * 8. Holidays remove scheduled segments for that date (all branches or one branch).
 */
import type { Ctx } from './context.ts';
import { HttpError } from './context.ts';
import { newId } from './crypto.ts';
import { all, one, run, type Row } from './db.ts';
import type { Settings } from './settings.ts';
import { addDays, localDate, weekdayOf, zonedToMs } from './time.ts';

export type Candidate = { workDate: string; startAt: number; endAt: number; scheduleId: string };
export type EventType = 'clock_in' | 'clock_out';
export type NextEvent = {
  type: EventType;
  openShift: Row | null;
  candidate: Candidate | null;
  outsideSchedule: boolean;
};

export const DEFAULT_MAX_SHIFT_HOURS = 16;

export async function userTimeZone(ctx: Ctx, user: Row, settings: Settings): Promise<string> {
  if (user.branch_id) {
    const b = await one(ctx.db, 'SELECT timezone FROM branches WHERE id = ?', user.branch_id);
    if (b) return b.timezone;
  }
  return settings.org_timezone;
}

export async function isHoliday(ctx: Ctx, date: string, branchId: string | null): Promise<boolean> {
  return !!await one(ctx.db, "SELECT 1 FROM holidays WHERE date = ? AND (branch_id IS NULL OR branch_id = COALESCE(?, ''))", date, branchId);
}

export async function segmentsForDate(ctx: Ctx, schedule: Row, segments: Row[], date: string, tz: string, branchId: string | null): Promise<Candidate[]> {
  if (await isHoliday(ctx, date, branchId)) return [];
  return segmentsOn(schedule, segments, date, tz);
}

/** Scheduled segments for one (non-holiday) date. Pure, so reports can check holidays in bulk. */
export function segmentsOn(schedule: Row, segments: Row[], date: string, tz: string): Candidate[] {
  const wd = weekdayOf(date);
  return segments
    .filter((s) => s.weekday === wd)
    .map((s) => {
      const startAt = zonedToMs(date, s.start_time, tz);
      const endDate = s.end_time <= s.start_time ? addDays(date, 1) : date;
      return { workDate: date, startAt, endAt: zonedToMs(endDate, s.end_time, tz), scheduleId: schedule.id };
    })
    .sort((a, b) => a.startAt - b.startAt);
}

export async function loadSchedule(ctx: Ctx, scheduleId: string | null): Promise<{ schedule: Row; segments: Row[] } | null> {
  if (!scheduleId) return null;
  const schedule = await one(ctx.db, 'SELECT * FROM schedules WHERE id = ?', scheduleId);
  if (!schedule) return null;
  return { schedule, segments: await all(ctx.db, 'SELECT * FROM schedule_segments WHERE schedule_id = ?', scheduleId) };
}

export async function matchClockIn(ctx: Ctx, user: Row, branchId: string, tz: string, t: number): Promise<Candidate | null> {
  const loaded = await loadSchedule(ctx, user.schedule_id);
  if (!loaded) return null;
  const { schedule, segments } = loaded;
  const today = localDate(t, tz);
  const early = schedule.early_clock_in_minutes * 60_000;
  const perDay = await Promise.all([addDays(today, -1), today, addDays(today, 1)].map((d) => segmentsForDate(ctx, schedule, segments, d, tz, branchId)));
  const candidates = perDay.flat().filter((c) => t >= c.startAt - early && t <= c.endAt);
  return candidates[0] ?? null;
}

export async function closeStaleShifts(ctx: Ctx, userId: string | null): Promise<number> {
  const now = ctx.now();
  const open = userId
    ? await all(ctx.db, "SELECT s.*, sc.max_shift_hours FROM shifts s LEFT JOIN schedules sc ON sc.id = s.schedule_id WHERE s.status = 'open' AND s.user_id = ?", userId)
    : await all(ctx.db, "SELECT s.*, sc.max_shift_hours FROM shifts s LEFT JOIN schedules sc ON sc.id = s.schedule_id WHERE s.status = 'open'");
  let closed = 0;
  for (const s of open) {
    const maxMs = (s.max_shift_hours ?? DEFAULT_MAX_SHIFT_HOURS) * 3600_000;
    if (s.clock_in_at !== null && now - s.clock_in_at > maxMs) {
      await run(ctx.db, "UPDATE shifts SET status = 'missed_clock_out', updated_at = ? WHERE id = ? AND status = 'open'", now, s.id);
      closed++;
    }
  }
  return closed;
}

/** Decides what the next scan means for this employee, or throws a user-facing rejection. */
export async function resolveNextEvent(ctx: Ctx, user: Row, branchId: string, tz: string, settings: Settings): Promise<NextEvent> {
  const now = ctx.now();
  await closeStaleShifts(ctx, user.id);
  const last = await one(
    ctx.db,
    "SELECT event_type, server_time FROM attendance_events WHERE user_id = ? AND verification_status != 'rejected' ORDER BY server_time DESC LIMIT 1",
    user.id,
  );
  if (last && now - last.server_time < settings.min_event_interval_minutes * 60_000) {
    throw new HttpError(409, 'repeated_scan', 'This scan repeats your previous one. No new record was made.', {
      lastEventType: last.event_type,
      lastEventAt: last.server_time,
      nextAllowedAt: last.server_time + settings.min_event_interval_minutes * 60_000,
    });
  }
  const openShift = await one(ctx.db, "SELECT * FROM shifts WHERE user_id = ? AND status = 'open'", user.id) ?? null;
  if (openShift) return { type: 'clock_out', openShift, candidate: null, outsideSchedule: false };

  const candidate = await matchClockIn(ctx, user, branchId, tz, now);
  const outsideSchedule = !!user.schedule_id && !candidate;
  if (outsideSchedule && settings.outside_schedule_policy === 'reject') {
    throw new HttpError(422, 'outside_schedule', 'You are not scheduled to work now. Ask an Admin if this is wrong.');
  }
  return { type: 'clock_in', openShift: null, candidate, outsideSchedule };
}

export type RecordInput = {
  user: Row;
  branchId: string;
  tz: string;
  scanSessionId: string;
  next: NextEvent;
  verificationStatus: 'captured' | 'pending_review' | 'exception';
  riskFlags: string[];
  selfieId: string | null;
  exceptionCategory?: string | null;
  exceptionNote?: string | null;
};

/** Must be called inside a transaction. Returns the new event id. */
export async function recordEvent(ctx: Ctx, input: RecordInput): Promise<{ eventId: string; shiftId: string; serverTime: number }> {
  const now = ctx.now();
  const eventId = newId();
  let shiftId: string;
  if (input.next.type === 'clock_in') {
    shiftId = newId();
    const c = input.next.candidate;
    let late = 0;
    if (c) {
      const sched = await one(ctx.db, 'SELECT grace_minutes FROM schedules WHERE id = ?', c.scheduleId);
      const grace = (sched?.grace_minutes ?? 0) * 60_000;
      const priorOnSegment = await one(
        ctx.db,
        "SELECT 1 FROM shifts WHERE user_id = ? AND segment_start_at = ? AND status != 'void'",
        input.user.id,
        c.startAt,
      );
      if (!priorOnSegment && now > c.startAt + grace) late = Math.floor((now - c.startAt) / 60_000);
    }
    await run(
      ctx.db,
      `INSERT INTO shifts (id, user_id, branch_id, work_date, schedule_id, segment_start_at, segment_end_at, outside_schedule,
        clock_in_event_id, clock_in_at, effective_in_at, status, late_minutes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
      shiftId,
      input.user.id,
      input.branchId,
      c?.workDate ?? localDate(now, input.tz),
      c?.scheduleId ?? input.user.schedule_id ?? null,
      c?.startAt ?? null,
      c?.endAt ?? null,
      input.next.outsideSchedule ? 1 : 0,
      eventId,
      now,
      now,
      late,
      now,
      now,
    );
  } else {
    const shift = input.next.openShift!;
    shiftId = shift.id;
    let early = 0;
    if (shift.segment_end_at) {
      const sched = await one(ctx.db, 'SELECT grace_minutes FROM schedules WHERE id = ?', shift.schedule_id);
      const grace = (sched?.grace_minutes ?? 0) * 60_000;
      if (now < shift.segment_end_at - grace) early = Math.floor((shift.segment_end_at - now) / 60_000);
    }
    const res = await run(
      ctx.db,
      `UPDATE shifts SET clock_out_event_id = ?, clock_out_at = ?, effective_out_at = ?, status = 'closed',
        early_leave_minutes = ?, updated_at = ? WHERE id = ? AND status = 'open'`,
      eventId,
      now,
      now,
      early,
      now,
      shiftId,
    );
    if (Number(res.changes) !== 1) throw new HttpError(409, 'state_changed', 'Your attendance changed during this scan. Please scan again.');
  }
  await run(
    ctx.db,
    `INSERT INTO attendance_events (id, user_id, shift_id, branch_id, scan_session_id, event_type, server_time, verification_status,
      risk_flags, selfie_id, exception_category, exception_note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    eventId,
    input.user.id,
    shiftId,
    input.branchId,
    input.scanSessionId,
    input.next.type,
    now,
    input.verificationStatus,
    JSON.stringify(input.riskFlags),
    input.selfieId,
    input.exceptionCategory ?? null,
    input.exceptionNote ?? null,
    now,
  );
  return { eventId, shiftId, serverTime: now };
}
