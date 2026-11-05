import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { one } from '../server/db.ts';
import { clock, Client, loggedIn, PASSWORD, setup, type Harness } from './helpers.ts';

let h: Harness;
let admin: Client;
let ops = '';

before(async () => {
  h = await setup();
  admin = await loggedIn(h, h.users.admin);
});
after(() => h.close());
beforeEach(async () => await h.ctx.limiter.clear());

describe('organisation managed by Admins', () => {
  test('an Admin can create a department with a code, a location and working hours', async () => {
    const d = await admin.post('/api/super/departments', { name: 'Operations', code: 'ops' });
    assert.equal(d.status, 201, JSON.stringify(d.body));
    ops = d.body.id;
    assert.equal((await one(h.ctx.db, 'SELECT code FROM departments WHERE id = ?', ops))!.code, 'OPS');
    const b = await admin.post('/api/super/branches', { name: 'Alexandria', code: 'ALX', timezone: 'Africa/Cairo' });
    assert.equal(b.status, 201);
    const s = await admin.post('/api/super/schedules', { name: 'Early 08-16', graceMinutes: 5, segments: [{ weekday: 1, start: '08:00', end: '16:00' }] });
    assert.equal(s.status, 201);
    const org = await admin.get('/api/super/org');
    assert.equal(org.status, 200);
    assert.deepEqual(org.body.displays, [], 'kiosk screens are Super Admin only');
    const early = org.body.schedules.find((x: any) => x.name === 'Early 08-16');
    assert.deepEqual(early.segments, [{ weekday: 1, start_time: '08:00', end_time: '16:00' }]);
  });

  test('an Admin can mark a range of days as holidays, and they are not absences', async () => {
    const r = await admin.post('/api/super/holidays', { date: '2026-10-26', dateTo: '2026-10-28', name: 'Eid' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.ids.length, 3);
    // overlapping range: existing days are skipped
    const again = await admin.post('/api/super/holidays', { date: '2026-10-28', dateTo: '2026-10-29', name: 'Eid' });
    assert.equal(again.body.ids.length, 1);
    assert.equal((await admin.post('/api/super/holidays', { date: '2026-10-26', name: 'Eid' })).status, 409);
    assert.equal((await admin.post('/api/super/holidays', { date: '2026-10-10', dateTo: '2026-10-01', name: 'Bad' })).status, 400);
    assert.equal((await admin.post('/api/super/holidays', { date: '2026-01-01', dateTo: '2026-03-01', name: 'Too long' })).body.error.code, 'invalid_range');
    const emp = await loggedIn(h, h.users.emp2);
    const att = await emp.get('/api/me/attendance?from=2026-10-26&to=2026-10-29');
    assert.ok(att.body.days.every((d: any) => d.status === 'holiday'));
    assert.equal(att.body.summary.absentDays, 0);
    // removing one day works too
    const hid = (await one(h.ctx.db, "SELECT id FROM holidays WHERE date = '2026-10-29'"))!.id;
    assert.equal((await admin.req('DELETE', `/api/super/holidays/${hid}`)).status, 200);
  });

  test('department codes are validated and unique', async () => {
    assert.equal((await admin.post('/api/super/departments', { name: 'X', code: 'x' })).body.error.code, 'invalid_department_code');
    assert.equal((await admin.post('/api/super/departments', { name: 'Y', code: 'EMP' })).body.error.code, 'invalid_department_code');
    assert.equal((await admin.post('/api/super/departments', { name: 'Ops 2', code: 'OPS' })).status, 409);
  });

  test('kiosk pairing, settings, audit and security stay Super Admin only', async () => {
    assert.equal((await admin.post(`/api/super/branches/${h.branch.id}/displays`, { name: 'Lobby 2' })).status, 403);
    assert.equal((await admin.get('/api/super/settings')).status, 403);
    assert.equal((await admin.get('/api/super/audit')).status, 403);
    assert.equal((await admin.get(`/api/super/users/${h.users.emp.id}/security`)).status, 403);
    const emp = await loggedIn(h, h.users.emp);
    assert.equal((await emp.get('/api/super/org')).status, 403);
    assert.equal((await emp.post('/api/super/departments', { name: 'Z', code: 'ZZ' })).status, 403);
  });
});

describe('generated employee numbers', () => {
  test('numbers follow the department code and count up', async () => {
    const a = await admin.post('/api/admin/users', { fullName: 'A One', email: 'a1@example.com', departmentId: ops });
    const b = await admin.post('/api/admin/users', { fullName: 'B Two', email: 'b2@example.com', departmentId: ops });
    const c = await admin.post('/api/admin/users', { fullName: 'C Three', email: 'c3@example.com' });
    const num = async (id: string) => (await one(h.ctx.db, 'SELECT employee_number FROM users WHERE id = ?', id))!.employee_number;
    assert.equal(await num(a.body.id), 'OPS-0001');
    assert.equal(await num(b.body.id), 'OPS-0002');
    assert.equal(await num(c.body.id), 'EMP-0001');
    // a typed number is kept as-is
    const d = await admin.post('/api/admin/users', { fullName: 'D Four', email: 'd4@example.com', employeeNumber: 'CUSTOM-7', departmentId: ops });
    assert.equal(await num(d.body.id), 'CUSTOM-7');
  });
});

describe('Admins managing employee accounts', () => {
  test('resetting a password issues a temporary one and signs the employee out', async () => {
    const victim = await loggedIn(h, h.users.emp2);
    const noReason = await admin.post(`/api/admin/users/${h.users.emp2.id}/reset-password`, {});
    assert.equal(noReason.body.error.code, 'reason_required');
    const r = await admin.post(`/api/admin/users/${h.users.emp2.id}/reset-password`, { reason: 'Forgot password at reception' });
    assert.equal(r.status, 200);
    assert.equal((await victim.get('/api/me')).status, 401);
    const fresh = new Client(h.base);
    const login = await fresh.login(h.users.emp2, r.body.temporaryPassword);
    assert.equal(login.body.gate, 'password_change');
  });

  test('an Admin cannot reset or delete Admins, Super Admins or themselves', async () => {
    for (const u of [h.users.reviewer, h.users.admin]) {
      const r = await admin.post(`/api/admin/users/${u.id}/reset-password`, { reason: 'Trying to escalate' });
      assert.equal(r.status, 403);
      assert.equal(r.body.error.code, 'cannot_manage_user');
      assert.equal((await admin.post(`/api/admin/users/${u.id}/delete`, { reason: 'Trying to remove' })).status, 403);
    }
    assert.equal((await admin.post(`/api/admin/users/${h.users.superAdmin.id}/delete`, { reason: 'Hidden account' })).status, 404);
    assert.ok(await one(h.ctx.db, "SELECT 1 FROM audit_log WHERE action = 'user.manage_denied' AND actor_id = ?", h.users.admin.id));
  });

  test('deleting an employee without history removes the account', async () => {
    const created = await admin.post('/api/admin/users', { fullName: 'Temp Hire', email: 'temp@example.com' });
    const r = await admin.post(`/api/admin/users/${created.body.id}/delete`, { reason: 'Created by mistake' });
    assert.equal(r.status, 200);
    assert.equal(r.body.result, 'deleted');
    assert.equal(await one(h.ctx.db, 'SELECT 1 FROM users WHERE id = ?', created.body.id), undefined);
    const log = (await one(h.ctx.db, "SELECT details FROM audit_log WHERE action = 'user.deleted' AND target_id = ?", created.body.id))!;
    assert.equal(JSON.parse(log.details).email, 'temp@example.com');
  });

  test('deleting an employee with attendance deactivates instead and keeps the records', async () => {
    const c = await loggedIn(h, h.users.night);
    h.setTime('2026-11-02', '21:55');
    await clock(h, c);
    // hours have passed in the test clock, so the Admin confirms their password again
    await admin.post('/api/auth/reauth', { password: PASSWORD });
    const r = await admin.post(`/api/admin/users/${h.users.night.id}/delete`, { reason: 'Left the company' });
    assert.equal(r.body.result, 'deactivated');
    assert.equal((await one(h.ctx.db, 'SELECT status FROM users WHERE id = ?', h.users.night.id))!.status, 'deactivated');
    assert.ok(await one(h.ctx.db, 'SELECT 1 FROM attendance_events WHERE user_id = ?', h.users.night.id));
    assert.equal((await c.get('/api/me')).status, 401);
  });
});

describe('lateness', () => {
  test('a late clock-in is reported on the scan result and in the Admin feed', async () => {
    const c = await loggedIn(h, h.users.emp);
    h.setTime('2026-11-03', '09:25'); // schedule 09:00, grace 10 min
    const r = await clock(h, c);
    assert.equal(r.body.lateMinutes, 25);
    const feed = await admin.get('/api/admin/feed?date=2026-11-03');
    const item = feed.body.items.find((i: any) => i.userId === h.users.emp.id && i.eventType === 'clock_in');
    assert.equal(item.lateMinutes, 25);
    h.setTime('2026-11-03', '16:00');
    const out = await clock(h, c);
    assert.equal(out.body.lateMinutes, 0);
    assert.equal(out.body.earlyLeaveMinutes, 60);
  });

  test('an on-time clock-in is not marked late', async () => {
    const c = await loggedIn(h, h.users.emp);
    h.setTime('2026-11-04', '09:08'); // inside the 10-minute grace period
    const r = await clock(h, c);
    assert.equal(r.body.lateMinutes, 0);
  });
});
