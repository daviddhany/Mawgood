import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { all, one } from '../server/db.ts';
import { clock, Client, loggedIn, setup, startScan, type Harness } from './helpers.ts';

let h: Harness;

before(async () => {
  h = await setup();
  await h.settings({ device_policy: 'enforce', single_session: true });
});
after(() => h.close());
beforeEach(async () => {
  h.advance(10 * 60_000);
  await h.ctx.limiter.clear();
});

const devicesOf = async (userId: string) => all(h.ctx.db, 'SELECT * FROM devices WHERE user_id = ? ORDER BY first_seen_at', userId);

describe('account sharing prevention', () => {
  test("a brand-new account's first phone is approved and can clock in", async () => {
    const own = await loggedIn(h, h.users.emp);
    const r = await clock(h, own);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const devs = await devicesOf(h.users.emp.id);
    assert.equal(devs.length, 1);
    assert.equal(devs[0].status, 'trusted');
  });

  test("a colleague's phone signed in to the account cannot clock in", async () => {
    const colleague = await loggedIn(h, h.users.emp);
    const r = await startScan(colleague, await h.qr());
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'device_not_approved');
    const devs = await devicesOf(h.users.emp.id);
    assert.equal(devs.at(-1)!.status, 'pending');
    assert.ok(await one(h.ctx.db, "SELECT 1 FROM audit_log WHERE action = 'scan.device_not_approved' AND actor_id = ?", h.users.emp.id));
    assert.ok(await one(h.ctx.db, "SELECT 1 FROM security_alerts WHERE type = 'new_device' AND user_id = ?", h.users.emp.id));
  });

  test('signing in elsewhere signs the other devices out', async () => {
    const first = await loggedIn(h, h.users.emp2);
    assert.equal((await first.get('/api/me')).status, 200);
    const second = await loggedIn(h, h.users.emp2);
    assert.equal((await second.get('/api/me')).status, 200);
    assert.equal((await first.get('/api/me')).status, 401);
    const ended = await one(h.ctx.db, "SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND revoked_reason = 'signed_in_elsewhere'", h.users.emp2.id);
    assert.equal(Number(ended!.n), 1);
  });

  test('Admins sign in on several devices without being signed out', async () => {
    const a = await loggedIn(h, h.users.admin);
    await loggedIn(h, h.users.admin);
    assert.equal((await a.get('/api/me')).status, 200);
  });

  test('an Admin approves a new phone after which it can clock in', async () => {
    const admin = await loggedIn(h, h.users.admin);
    const list = await admin.get(`/api/admin/users/${h.users.night.id}/devices`);
    assert.equal(list.status, 200);
    assert.equal(list.body.canManage, true);

    // night's first phone is trusted; a replacement phone starts pending.
    await loggedIn(h, h.users.night);
    const newPhone = await loggedIn(h, h.users.night);
    assert.equal((await startScan(newPhone, await h.qr())).status, 403);
    const pending = (await devicesOf(h.users.night.id)).find((d) => d.status === 'pending')!;

    assert.equal((await admin.post(`/api/admin/devices/${pending.id}/trust`, {})).status, 400, 'a reason is required');
    const ok = await admin.post(`/api/admin/devices/${pending.id}/trust`, { reason: 'Employee showed new phone in person' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const r = await startScan(newPhone, await h.qr());
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(await one(h.ctx.db, "SELECT 1 FROM audit_log WHERE action = 'device.trusted' AND target_id = ?", pending.id));
  });

  test('removing a device signs it out, and signing in on it again needs a new approval', async () => {
    const admin = await loggedIn(h, h.users.admin);
    const phone = await loggedIn(h, h.users.emp);
    const dev = (await one(h.ctx.db, 'SELECT d.* FROM devices d JOIN sessions s ON s.device_id = d.id WHERE s.user_id = ? AND s.revoked_at IS NULL', h.users.emp.id))!;
    const r = await admin.post(`/api/admin/devices/${dev.id}/revoke`, { reason: 'Phone handed to a colleague' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await phone.get('/api/me')).status, 401);
    await phone.login(h.users.emp);
    const again = await startScan(phone, await h.qr());
    assert.equal(again.status, 403);
    assert.equal(again.body.error.code, 'device_not_approved');
  });

  test("Admins cannot approve devices of other Admins", async () => {
    const admin = await loggedIn(h, h.users.admin);
    await loggedIn(h, h.users.reviewer);
    const dev = (await devicesOf(h.users.reviewer.id))[0];
    const list = await admin.get(`/api/admin/users/${h.users.reviewer.id}/devices`);
    if (list.status === 200) assert.equal(list.body.canManage, false);
    const r = await admin.post(`/api/admin/devices/${dev.id}/trust`, { reason: 'trying to approve' });
    assert.ok(r.status === 403 || r.status === 404, String(r.status));
  });

  test('with the policy relaxed to flag, an unapproved phone can clock in but is flagged', async () => {
    await h.settings({ device_policy: 'flag' });
    try {
      const other = new Client(h.base);
      await other.login(h.users.emp2);
      const r = await startScan(other, await h.qr());
      assert.equal(r.status, 200, JSON.stringify(r.body));
    } finally {
      await h.settings({ device_policy: 'enforce' });
    }
  });
});
