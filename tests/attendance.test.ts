import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { closeStaleShifts } from '../server/attendance.ts';
import { all, one, run } from '../server/db.ts';
import { clock, loggedIn, setup, startScan, submitSelfie, type Client, type Harness } from './helpers.ts';

let h: Harness;

before(async () => {
  h = await setup();
});
after(() => h.close());
beforeEach(async () => await h.ctx.limiter.clear());

async function shifts(userId: string) {
  return await all(h.ctx.db, 'SELECT * FROM shifts WHERE user_id = ? ORDER BY created_at', userId);
}

describe('attendance rules', () => {
  let emp: Client;
  before(async () => {
    emp = await loggedIn(h, h.users.emp);
  });

  test('first valid scan clocks in, next clocks out; lateness and hours are computed', async () => {
    h.setTime('2026-11-02', '09:20'); // 20 min late, grace is 10
    const a = await clock(h, emp);
    assert.equal(a.body.eventType, 'clock_in');
    assert.equal(a.body.result, 'recorded');
    h.setTime('2026-11-02', '17:05');
    const b = await clock(h, emp);
    assert.equal(b.body.eventType, 'clock_out');
    const [s] = await shifts(h.users.emp.id);
    assert.equal(s.status, 'closed');
    assert.equal(s.late_minutes, 20);
    assert.equal(s.work_date, '2026-11-02');
    const att = await emp.get('/api/me/attendance?from=2026-11-02&to=2026-11-02');
    assert.equal(att.body.days[0].status, 'late');
    assert.equal(att.body.days[0].workedMinutes, 7 * 60 + 45);
  });

  test('a repeated scan right after clocking is rejected and records nothing', async () => {
    h.setTime('2026-11-03', '08:58');
    await clock(h, emp);
    h.advance(60_000);
    const before = (await shifts(h.users.emp.id)).length;
    const r = await startScan(emp, await h.qr());
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'repeated_scan');
    assert.equal(r.body.error.lastEventType, 'clock_in');
    assert.equal(r.body.error.nextAllowedAt, r.body.error.lastEventAt + 5 * 60_000);
    assert.equal((await shifts(h.users.emp.id)).length, before);
  });

  test('a missed clock-out closes the shift and the next scan starts a new clock-in', async () => {
    // emp is clocked in since 2026-11-03 08:58 and never clocks out
    h.setTime('2026-11-04', '08:59');
    const r = await clock(h, emp);
    assert.equal(r.body.eventType, 'clock_in');
    const list = await shifts(h.users.emp.id);
    const missed = list.find((s) => s.work_date === '2026-11-03')!;
    assert.equal(missed.status, 'missed_clock_out');
    assert.equal(missed.effective_out_at, null);
    const att = await emp.get('/api/me/attendance?from=2026-11-03&to=2026-11-03');
    assert.equal(att.body.days[0].status, 'incomplete');
    assert.equal(att.body.days[0].workedMinutes, 0);
    h.setTime('2026-11-04', '17:00');
    await clock(h, emp);
  });

  test('the background job also closes stale open shifts', async () => {
    h.setTime('2026-11-05', '09:00');
    await clock(h, emp);
    h.setTime('2026-11-06', '02:00');
    assert.equal(await closeStaleShifts(h.ctx, null), 1);
    assert.equal((await one(h.ctx.db, "SELECT COUNT(*) AS n FROM shifts WHERE user_id = ? AND status = 'open'", h.users.emp.id))!.n, 0);
  });

  test('overnight shifts belong to the date they start and clock out the next morning', async () => {
    const night = await loggedIn(h, h.users.night);
    h.setTime('2026-11-06', '21:55');
    const a = await clock(h, night);
    assert.equal(a.body.eventType, 'clock_in');
    h.setTime('2026-11-07', '06:02');
    const b = await clock(h, night);
    assert.equal(b.body.eventType, 'clock_out');
    const [s] = await shifts(h.users.night.id);
    assert.equal(s.work_date, '2026-11-06');
    assert.equal(s.late_minutes, 0);
    assert.equal(s.early_leave_minutes, 0);
    assert.equal(Math.round((s.effective_out_at - s.effective_in_at) / 60_000), 8 * 60 + 7);
  });

  test('multiple shifts per day are supported; lateness counts once per scheduled segment', async () => {
    const c = await loggedIn(h, h.users.emp2);
    h.setTime('2026-11-07', '09:30');
    await clock(h, c);
    h.setTime('2026-11-07', '12:00');
    await clock(h, c);
    h.setTime('2026-11-07', '13:00');
    const again = await clock(h, c);
    assert.equal(again.body.eventType, 'clock_in');
    h.setTime('2026-11-07', '17:00');
    await clock(h, c);
    const list = (await shifts(h.users.emp2.id)).filter((s) => s.work_date === '2026-11-07');
    assert.equal(list.length, 2);
    assert.equal(list[0].late_minutes, 30);
    assert.equal(list[0].early_leave_minutes, 300);
    assert.equal(list[1].late_minutes, 0);
    const att = await c.get('/api/me/attendance?from=2026-11-07&to=2026-11-07');
    assert.equal(att.body.days[0].workedMinutes, 150 + 240);
  });

  test('scans outside scheduled hours are flagged, or rejected when policy says so', async () => {
    const c = await loggedIn(h, h.users.emp2);
    h.setTime('2026-11-08', '03:00'); // day shift employee at 3am
    const flagged = await clock(h, c);
    assert.equal(flagged.body.result, 'pending_review');
    assert.ok(flagged.body.reviewReasons.includes('outside_schedule'));
    h.setTime('2026-11-08', '03:30');
    await clock(h, c); // clock out
    await h.settings({ outside_schedule_policy: 'reject' });
    h.setTime('2026-11-08', '04:00');
    const rejected = await startScan(c, await h.qr());
    await h.settings({ outside_schedule_policy: 'flag' });
    assert.equal(rejected.status, 422);
    assert.equal(rejected.body.error.code, 'outside_schedule');
  });

  test('if attendance changes between scan and selfie, the stale scan is rejected', async () => {
    const c = await loggedIn(h, h.users.emp2);
    h.setTime('2026-11-09', '09:00');
    const qr = await h.qr();
    const first = await startScan(c, qr);
    h.advance(20_000);
    const second = await startScan(c, await h.qr()); // both think "clock_in"
    assert.equal(first.body.eventType, 'clock_in');
    assert.equal(second.body.eventType, 'clock_in');
    assert.equal((await submitSelfie(c, first.body)).status, 200);
    const stale = await submitSelfie(c, second.body);
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.code, 'repeated_scan');
    assert.equal((await one(h.ctx.db, 'SELECT status FROM scan_sessions WHERE id = ?', second.body.scanSessionId))!.status, 'rejected');
  });

  test('absences are reported for scheduled working days with no attendance; holidays are excluded', async () => {
    await run(h.ctx.db, "INSERT INTO holidays (id, date, name, created_at) VALUES ('h1-holiday-id', '2026-11-11', 'Holiday', 0)");
    h.setTime('2026-11-13', '12:00');
    const c = await loggedIn(h, h.users.emp2);
    const att = await c.get('/api/me/attendance?from=2026-11-10&to=2026-11-13');
    const byDate = Object.fromEntries(att.body.days.map((d: any) => [d.date, d.status]));
    assert.equal(byDate['2026-11-10'], 'absent');
    assert.equal(byDate['2026-11-11'], 'holiday');
    assert.equal(byDate['2026-11-13'], 'not_arrived');
    assert.equal(att.body.summary.absentDays, 2);
  });
});
