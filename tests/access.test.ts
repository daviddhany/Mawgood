import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { one } from '../server/db.ts';
import { clock, Client, loggedIn, setup, type Harness } from './helpers.ts';

let h: Harness;
let emp: Client;
let emp2: Client;
let admin: Client;
let reviewer: Client;
let superAdmin: Client;
let selfieId: string;

before(async () => {
  h = await setup();
  emp = await loggedIn(h, h.users.emp);
  emp2 = await loggedIn(h, h.users.emp2);
  admin = await loggedIn(h, h.users.admin);
  reviewer = await loggedIn(h, h.users.reviewer);
  superAdmin = await loggedIn(h, h.users.superAdmin);
  await clock(h, emp);
  selfieId = (await one(h.ctx.db, 'SELECT id FROM selfies WHERE user_id = ?', h.users.emp.id))!.id;
});
after(() => h.close());
beforeEach(async () => await h.ctx.limiter.clear());

describe('employee isolation', () => {
  test('employees cannot use admin or super admin APIs', async () => {
    for (const p of ['/api/admin/dashboard', '/api/admin/users', `/api/admin/users/${h.users.emp2.id}`, `/api/admin/users/${h.users.emp2.id}/attendance`, `/api/admin/selfies/${selfieId}`, '/api/super/audit']) {
      const r = await emp2.get(p);
      assert.equal(r.status, 403, p);
    }
  });

  test("an employee cannot read another employee's selfie or change roles", async () => {
    const r = await emp2.get(`/api/admin/selfies/${selfieId}`);
    assert.equal(r.status, 403);
    assert.equal(r.buf, undefined);
    const role = await emp2.req('PATCH', `/api/super/users/${h.users.emp2.id}`, { role: 'admin' });
    assert.equal(role.status, 403);
    assert.equal((await one(h.ctx.db, 'SELECT role FROM users WHERE id = ?', h.users.emp2.id))!.role, 'employee');
  });

  test("employee endpoints only ever return the caller's own data", async () => {
    const att = await emp2.get('/api/me/attendance');
    assert.ok(att.body.days.every((d: any) => d.shifts.length === 0)); // emp2 never clocked
    const ev = await emp2.get('/api/me/events');
    assert.equal(ev.body.events.length, 0);
    const own = await emp.get('/api/me/events');
    assert.equal(own.body.events.length, 1);
    assert.equal('selfieId' in own.body.events[0], false);
  });

  test("an exception request cannot reference another employee's shift", async () => {
    const shiftId = (await one(h.ctx.db, 'SELECT id FROM shifts WHERE user_id = ?', h.users.emp.id))!.id;
    const r = await emp2.post('/api/me/exceptions', { category: 'wrong_time', message: 'Please fix this', shiftId });
    assert.equal(r.status, 404);
  });

  test('timestamps cannot be edited through any employee endpoint', async () => {
    const r = await emp.post('/api/admin/adjustments', { kind: 'set_clock_in', shiftId: 'x', value: 0, reason: 'I was early' });
    assert.equal(r.status, 403);
  });

  test('state-changing requests need the CSRF token and same origin', async () => {
    const noToken = await emp.post('/api/me/notice-ack', {}, { noCsrf: true });
    assert.equal(noToken.status, 403);
    assert.equal(noToken.body.error.code, 'csrf_failed');
    const badOrigin = await emp.post('/api/me/notice-ack', {}, { headers: { origin: 'https://evil.example' } });
    assert.equal(badOrigin.status, 403);
    assert.equal(badOrigin.body.error.code, 'bad_origin');
  });

  test('unauthenticated requests are refused', async () => {
    const anon = new Client(h.base);
    assert.equal((await anon.get('/api/me/status')).status, 401);
    assert.equal((await anon.get(`/api/admin/selfies/${selfieId}`)).status, 401);
  });
});

describe('admin permissions', () => {
  test('only authorized reviewers can open selfies, and every view is audited', async () => {
    const denied = await admin.get(`/api/admin/selfies/${selfieId}`);
    assert.equal(denied.status, 403);
    assert.ok(await one(h.ctx.db, "SELECT 1 FROM audit_log WHERE action = 'selfie.view_denied' AND actor_id = ?", h.users.admin.id));
    const ok = await reviewer.get(`/api/admin/selfies/${selfieId}`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'image/jpeg');
    assert.match(ok.headers.get('cache-control') ?? '', /no-store/);
    const log = await one(h.ctx.db, "SELECT * FROM audit_log WHERE action = 'selfie.viewed' AND actor_id = ? AND target_id = ?", h.users.reviewer.id, selfieId);
    assert.ok(log);
    // non-reviewer admins don't even receive selfie ids
    const ev = await admin.get(`/api/admin/users/${h.users.emp.id}/events`);
    assert.equal(ev.body.events[0].selfieId, null);
  });

  test('admins cannot create accounts, manage super admins or raise their own permissions', async () => {
    const create = await admin.post('/api/super/users', { role: 'super_admin', email: 'x@example.com', fullName: 'X', employeeNumber: 'X1' });
    assert.equal(create.status, 403);
    const self = await admin.req('PATCH', `/api/super/users/${h.users.admin.id}`, { role: 'super_admin' });
    assert.equal(self.status, 403);
    const view = await admin.get(`/api/admin/users/${h.users.superAdmin.id}`);
    assert.equal(view.status, 404);
    const list = await admin.get('/api/admin/users');
    assert.ok(list.body.users.every((u: any) => u.role !== 'super_admin'));
    assert.equal((await one(h.ctx.db, 'SELECT role FROM users WHERE id = ?', h.users.admin.id))!.role, 'admin');
  });

  test('super admins need a recent password confirmation for sensitive changes', async () => {
    h.advance(20 * 60_000);
    const r = await superAdmin.post('/api/super/users', { role: 'admin', email: 'new@example.com', fullName: 'New Admin', employeeNumber: 'A900' });
    assert.equal(r.status, 401);
    assert.equal(r.body.error.code, 'reauth_required');
    await superAdmin.post('/api/auth/reauth', { password: 'correct-horse-battery-9' });
    const ok = await superAdmin.post('/api/super/users', { role: 'admin', email: 'new@example.com', fullName: 'New Admin', employeeNumber: 'A900' });
    assert.equal(ok.status, 201);
    assert.ok(ok.body.temporaryPassword.length >= 16);
    // the new account must change the temporary password before doing anything else
    const c = new Client(h.base);
    await c.login((await one(h.ctx.db, 'SELECT * FROM users WHERE id = ?', ok.body.id))!, ok.body.temporaryPassword);
    const blocked = await c.get('/api/admin/dashboard');
    assert.equal(blocked.body.error.code, 'gate_password_change');
  });

  test('the last super admin cannot be demoted or deactivated', async () => {
    await superAdmin.post('/api/auth/reauth', { password: 'correct-horse-battery-9' });
    const other = await superAdmin.req('PATCH', `/api/super/users/${h.users.superAdmin.id}`, { role: 'admin' });
    assert.equal(other.status, 403); // cannot change own role
    const deact = await superAdmin.post(`/api/super/users/${h.users.superAdmin.id}/deactivate`, { reason: 'Testing lockout' });
    assert.equal(deact.status, 403);
  });

  test('deactivating an employee revokes their sessions immediately', async () => {
    const victim = await loggedIn(h, h.users.night);
    const r = await superAdmin.post(`/api/super/users/${h.users.night.id}/deactivate`, { reason: 'Left the company' });
    assert.equal(r.status, 200);
    assert.equal((await victim.get('/api/me/status')).status, 401);
    const relogin = await new Client(h.base).login(h.users.night);
    assert.equal(relogin.status, 403);
    assert.equal(relogin.body.error.code, 'account_inactive');
  });
});
