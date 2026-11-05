import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { one } from '../server/db.ts';
import { Client, loggedIn, PASSWORD, setup, type Harness } from './helpers.ts';

let h: Harness;
let admin: Client;

before(async () => {
  h = await setup();
  admin = await loggedIn(h, h.users.admin);
});
after(() => h.close());
beforeEach(async () => await h.ctx.limiter.clear());

const newEmployee = (n: string, extra: Record<string, unknown> = {}) => ({
  fullName: `New Person ${n}`,
  email: `new${n}@example.com`,
  employeeNumber: `N${n}`,
  branchId: h.branch.id,
  scheduleId: h.schedule.id,
  ...extra,
});

describe('Admins creating accounts', () => {
  test('an Admin can create an employee, who must change the temporary password', async () => {
    const r = await admin.post('/api/admin/users', newEmployee('1'));
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.ok(r.body.temporaryPassword.length >= 16);
    const u = (await one(h.ctx.db, 'SELECT * FROM users WHERE id = ?', r.body.id))!;
    assert.equal(u.role, 'employee');
    assert.equal(u.must_change_password, 1);
    assert.equal(u.can_review_selfies, 0);
    assert.ok(await one(h.ctx.db, "SELECT 1 FROM audit_log WHERE action = 'user.created' AND actor_id = ? AND target_id = ?", h.users.admin.id, u.id));

    const c = new Client(h.base);
    const login = await c.login(u, r.body.temporaryPassword);
    assert.equal(login.body.gate, 'password_change');
  });

  test('an Admin cannot create Admin or Super Admin accounts, and the attempt is logged', async () => {
    for (const role of ['admin', 'super_admin']) {
      const r = await admin.post('/api/admin/users', newEmployee(role, { role }));
      assert.equal(r.status, 403, role);
      assert.equal(r.body.error.code, 'role_not_allowed');
    }
    assert.equal((await one(h.ctx.db, "SELECT COUNT(*) AS n FROM users WHERE email LIKE 'newadmin%' OR email LIKE 'newsuper_admin%'"))!.n, 0);
    assert.ok(await one(h.ctx.db, "SELECT 1 FROM audit_log WHERE action = 'user.create_denied' AND actor_id = ?", h.users.admin.id));
  });

  test('an Admin cannot make someone a photo reviewer', async () => {
    const r = await admin.post('/api/admin/users', newEmployee('2', { canReviewSelfies: true }));
    assert.equal(r.status, 201);
    assert.equal((await one(h.ctx.db, 'SELECT can_review_selfies FROM users WHERE id = ?', r.body.id))!.can_review_selfies, 0);
  });

  test('creating an account needs a recent password confirmation', async () => {
    h.advance(20 * 60_000);
    const r = await admin.post('/api/admin/users', newEmployee('3'));
    assert.equal(r.status, 401);
    assert.equal(r.body.error.code, 'reauth_required');
    await admin.post('/api/auth/reauth', { password: PASSWORD });
    assert.equal((await admin.post('/api/admin/users', newEmployee('3'))).status, 201);
  });

  test('duplicates and bad references are refused', async () => {
    const dup = await admin.post('/api/admin/users', newEmployee('1'));
    assert.equal(dup.body.error.code, 'duplicate_user');
    const bad = await admin.post('/api/admin/users', newEmployee('4', { branchId: 'not-a-branch' }));
    assert.equal(bad.body.error.code, 'invalid_reference');
  });

  test('employees cannot create accounts', async () => {
    const emp = await loggedIn(h, h.users.emp);
    const r = await emp.post('/api/admin/users', newEmployee('5'));
    assert.equal(r.status, 403);
  });

  test('a Super Admin can still create any role through either route', async () => {
    const sa = await loggedIn(h, h.users.superAdmin);
    const a = await sa.post('/api/admin/users', newEmployee('6', { role: 'admin', canReviewSelfies: true }));
    assert.equal(a.status, 201);
    assert.equal((await one(h.ctx.db, 'SELECT role, can_review_selfies FROM users WHERE id = ?', a.body.id))!.can_review_selfies, 1);
    const b = await sa.post('/api/super/users', newEmployee('7', { role: 'super_admin' }));
    assert.equal(b.status, 201);
  });
});
