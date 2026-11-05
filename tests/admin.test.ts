import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { all, one, run } from '../server/db.ts';
import { zonedToMs } from '../server/time.ts';
import { clock, fakeJpeg, loggedIn, setup, startScan, TZ, type Client, type Harness } from './helpers.ts';

let h: Harness;
let emp: Client;
let admin: Client;
let reviewer: Client;

before(async () => {
  h = await setup();
  emp = await loggedIn(h, h.users.emp);
  admin = await loggedIn(h, h.users.admin);
  reviewer = await loggedIn(h, h.users.reviewer);
});
after(() => h.close());
beforeEach(async () => await h.ctx.limiter.clear());

describe('corrections', () => {
  test('fixing a missed clock-out requires a reason and keeps the original value', async () => {
    h.setTime('2026-11-02', '09:00');
    await clock(h, emp);
    h.setTime('2026-11-03', '08:00'); // missed clock-out gets closed by the next status check
    await emp.get('/api/me/status');
    const shift = (await one(h.ctx.db, 'SELECT * FROM shifts WHERE user_id = ?', h.users.emp.id))!;
    assert.equal(shift.status, 'missed_clock_out');

    const value = zonedToMs('2026-11-02', '17:00', TZ);
    const noReason = await admin.post('/api/admin/adjustments', { kind: 'set_clock_out', shiftId: shift.id, value });
    assert.equal(noReason.status, 400);
    assert.equal(noReason.body.error.code, 'reason_required');
    const shortReason = await admin.post('/api/admin/adjustments', { kind: 'set_clock_out', shiftId: shift.id, value, reason: 'ok' });
    assert.equal(shortReason.body.error.code, 'reason_required');
    const badOrder = await admin.post('/api/admin/adjustments', { kind: 'set_clock_out', shiftId: shift.id, value: zonedToMs('2026-11-02', '08:00', TZ), reason: 'Employee forgot' });
    assert.equal(badOrder.body.error.code, 'invalid_order');

    const ok = await admin.post('/api/admin/adjustments', { kind: 'set_clock_out', shiftId: shift.id, value, reason: 'Employee forgot to scan out, confirmed by manager' });
    assert.equal(ok.status, 201);
    const after = (await one(h.ctx.db, 'SELECT * FROM shifts WHERE id = ?', shift.id))!;
    assert.equal(after.status, 'closed');
    assert.equal(after.effective_out_at, value);
    assert.equal(after.clock_out_at, null, 'original (missing) value is preserved');

    const adj = await admin.get(`/api/admin/users/${h.users.emp.id}/adjustments`);
    const [a] = adj.body.adjustments;
    assert.equal(a.kind, 'set_clock_out');
    assert.equal(a.originalValue, null);
    assert.equal(a.adjustedValue, value);
    assert.equal(a.createdBy, h.users.admin.id);
    assert.equal(a.createdByName, 'User A001');
    assert.ok(a.createdAt);
    assert.ok(await one(h.ctx.db, "SELECT 1 FROM audit_log WHERE action = 'attendance.adjusted' AND actor_id = ? AND target_id = ?", h.users.admin.id, shift.id));

    const att = await emp.get('/api/me/attendance?from=2026-11-02&to=2026-11-02');
    assert.equal(att.body.days[0].workedMinutes, 8 * 60);
    assert.equal(att.body.days[0].shifts[0].adjusted, true);
  });

  test('changing a clock-in records original and adjusted values; events stay immutable', async () => {
    const shift = (await one(h.ctx.db, 'SELECT * FROM shifts WHERE user_id = ?', h.users.emp.id))!;
    const value = zonedToMs('2026-11-02', '08:45', TZ);
    const r = await admin.post('/api/admin/adjustments', { kind: 'set_clock_in', shiftId: shift.id, value, reason: 'Scanner queue, CCTV confirmed arrival' });
    assert.equal(r.status, 201);
    const adj = (await one(h.ctx.db, "SELECT * FROM adjustments WHERE shift_id = ? AND kind = 'set_clock_in'", shift.id))!;
    assert.equal(adj.original_value, shift.effective_in_at);
    assert.equal(adj.adjusted_value, value);
    const ev = (await one(h.ctx.db, 'SELECT server_time FROM attendance_events WHERE id = ?', shift.clock_in_event_id))!;
    assert.equal(ev.server_time, shift.clock_in_at, 'the original event time never changes');
    await assert.rejects(run(h.ctx.db, 'UPDATE attendance_events SET server_time = 1 WHERE id = ?', shift.clock_in_event_id), /immutable/);
    await assert.rejects(run(h.ctx.db, 'DELETE FROM adjustments'), /append-only/);
  });

  test('admins can add a forgotten shift, but never correct their own attendance', async () => {
    const r = await admin.post('/api/admin/adjustments', {
      kind: 'add_shift',
      userId: h.users.emp.id,
      workDate: '2026-10-29',
      clockIn: zonedToMs('2026-10-29', '09:00', TZ),
      clockOut: zonedToMs('2026-10-29', '17:00', TZ),
      reason: 'Worked off-site at client, approved',
    });
    assert.equal(r.status, 201);
    const self = await admin.post('/api/admin/adjustments', {
      kind: 'add_shift',
      userId: h.users.admin.id,
      workDate: '2026-10-29',
      clockIn: zonedToMs('2026-10-29', '09:00', TZ),
      clockOut: zonedToMs('2026-10-29', '17:00', TZ),
      reason: 'Giving myself hours',
    });
    assert.equal(self.status, 403);
    assert.equal(self.body.error.code, 'self_adjust');
  });
});

describe('reviews and exceptions', () => {
  let eventId: string;
  before(async () => {
    h.setTime('2026-11-04', '09:00');
    const s = await startScan(emp, await h.qr());
    const r = await emp.post(`/api/scan/${s.body.scanSessionId}/exception`, { category: 'camera_unavailable', note: 'Front camera broken' }, { headers: { 'x-scan-nonce': s.body.nonce } });
    eventId = (await one(h.ctx.db, 'SELECT id FROM attendance_events WHERE scan_session_id = ?', s.body.scanSessionId))!.id;
    assert.equal(r.status, 200);
  });

  test('approving an exception requires a reason', async () => {
    const r = await admin.post(`/api/admin/events/${eventId}/review`, { decision: 'approved' });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'reason_required');
    const ok = await admin.post(`/api/admin/events/${eventId}/review`, { decision: 'approved', reason: 'Phone camera repair receipt shown' });
    assert.equal(ok.status, 200);
    assert.equal((await one(h.ctx.db, 'SELECT verification_status FROM attendance_events WHERE id = ?', eventId))!.verification_status, 'approved');
  });

  test('rejecting requires a reason and removes the time from hours; history is kept', async () => {
    const r = await reviewer.post(`/api/admin/events/${eventId}/review`, { decision: 'rejected' });
    assert.equal(r.body.error.code, 'reason_required');
    const ok = await reviewer.post(`/api/admin/events/${eventId}/review`, { decision: 'rejected', reason: 'Employee was on leave that day' });
    assert.equal(ok.status, 200);
    const reviews = await all(h.ctx.db, 'SELECT * FROM reviews WHERE event_id = ? ORDER BY created_at', eventId);
    assert.deepEqual(reviews.map((x) => [x.decision, x.previous_status]), [['approved', 'exception'], ['rejected', 'approved']]);
    const shift = (await one(h.ctx.db, 'SELECT s.* FROM shifts s JOIN attendance_events e ON e.shift_id = s.id WHERE e.id = ?', eventId))!;
    assert.equal(shift.effective_in_at, null);
    assert.equal(shift.status, 'closed');
    const ev = await emp.get('/api/me/events?from=2026-11-04&to=2026-11-04');
    assert.equal(ev.body.events[0].verificationStatus, 'rejected');
    assert.equal(ev.body.events[0].review.reason, 'Employee was on leave that day');
  });

  test('a reviewer cannot review their own scan', async () => {
    const own = await loggedIn(h, h.users.reviewer);
    h.setTime('2026-11-05', '09:00');
    const s = await startScan(own, await h.qr());
    await own.req('POST', `/api/scan/${s.body.scanSessionId}/selfie`, undefined, { raw: fakeJpeg(), headers: { 'x-scan-nonce': s.body.nonce } });
    const ev = (await one(h.ctx.db, 'SELECT id FROM attendance_events WHERE scan_session_id = ?', s.body.scanSessionId))!;
    const r = await own.post(`/api/admin/events/${ev.id}/review`, { decision: 'rejected', reason: 'testing self review' });
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'self_review');
  });

  test('exception requests are resolved with a reason and appear in audit history', async () => {
    const req = await emp.post('/api/me/exceptions', { category: 'missed_clock_out', workDate: '2026-11-02', message: 'I forgot to scan out at 17:00' });
    assert.equal(req.status, 201);
    const noReason = await admin.post(`/api/admin/exceptions/${req.body.id}/resolve`, { decision: 'approved' });
    assert.equal(noReason.body.error.code, 'reason_required');
    const ok = await admin.post(`/api/admin/exceptions/${req.body.id}/resolve`, { decision: 'approved', reason: 'Corrected via adjustment' });
    assert.equal(ok.status, 200);
    const again = await admin.post(`/api/admin/exceptions/${req.body.id}/resolve`, { decision: 'rejected', reason: 'Changing my mind' });
    assert.equal(again.status, 409);
    const mine = await emp.get('/api/me/exceptions');
    assert.equal(mine.body.requests[0].status, 'approved');
    assert.equal(mine.body.requests[0].resolutionReason, 'Corrected via adjustment');

    const sa = await loggedIn(h, h.users.superAdmin);
    const audit = await sa.get('/api/super/audit');
    const actions = audit.body.entries.map((e: any) => e.action);
    for (const a of ['exception.requested', 'exception.approved', 'review.approved', 'review.rejected', 'attendance.adjusted', 'attendance.selfie_exception', 'auth.login']) {
      assert.ok(actions.includes(a), `audit should include ${a}`);
    }
    const entry = audit.body.entries.find((e: any) => e.action === 'review.rejected');
    assert.equal(entry.actor_id, h.users.reviewer.id);
    assert.equal(entry.details.reason, 'Employee was on leave that day');
    await assert.rejects(run(h.ctx.db, "UPDATE audit_log SET action = 'x'"), /append-only/);
    await assert.rejects(run(h.ctx.db, 'DELETE FROM audit_log'), /append-only/);
  });

  test('CSV exports contain no selfie data and neutralize formulas', async () => {
    await run(h.ctx.db, "UPDATE users SET full_name = '=HYPERLINK(\"http://x\")' WHERE id = ?", h.users.emp.id);
    const r = await admin.get(`/api/admin/users/${h.users.emp.id}/export.csv?from=2026-11-01&to=2026-11-05`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type')!, /text\/csv/);
    assert.ok(!/selfie/i.test(r.body));
    assert.ok(r.body.includes(`"'=HYPERLINK(""http://x"")"`));
  });
});
