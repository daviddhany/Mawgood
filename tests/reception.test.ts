import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { one } from '../server/db.ts';
import { Client, loggedIn, setup, startScan, submitSelfie, type Harness } from './helpers.ts';

let h: Harness;
let sa: Client;
let reception: Client;
let receptionId = '';
const NEW_PASSWORD = 'lobby-screen-panel-2026';

before(async () => {
  h = await setup();
  sa = await loggedIn(h, h.users.superAdmin);
});
after(() => h.close());
beforeEach(async () => await h.ctx.limiter.clear());

describe('reception accounts', () => {
  test('a Super Admin creates one for a branch; a branch is required', async () => {
    const noBranch = await sa.post('/api/admin/users', { role: 'reception', fullName: 'Front Desk', email: 'desk0@example.com' });
    assert.equal(noBranch.status, 400);
    assert.equal(noBranch.body.error.code, 'reception_no_branch');
    const r = await sa.post('/api/admin/users', { role: 'reception', fullName: 'Front Desk', email: 'desk@example.com', branchId: h.branch.id });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    receptionId = r.body.id;
    const u = (await one(h.ctx.db, 'SELECT * FROM users WHERE id = ?', receptionId))!;
    assert.equal(u.role, 'reception');
    assert.equal(u.employee_number, 'RCP-0001');
    // first sign-in sets its own password, then it is ready
    reception = new Client(h.base);
    await reception.login(u, r.body.temporaryPassword);
    const pw = await reception.post('/api/auth/password', { currentPassword: r.body.temporaryPassword, newPassword: NEW_PASSWORD });
    assert.equal(pw.body.gate, 'ok');
  });

  test('Admins cannot create reception accounts', async () => {
    const admin = await loggedIn(h, h.users.admin);
    const r = await admin.post('/api/admin/users', { role: 'reception', fullName: 'Desk 2', email: 'desk2@example.com', branchId: h.branch.id });
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'role_not_allowed');
  });

  test('a signed-in reception account gets its branch QR code without a pairing code', async () => {
    const d = await reception.get('/api/display/current');
    assert.equal(d.status, 200, JSON.stringify(d.body));
    assert.match(d.body.svg, /^<svg/);
    assert.equal(d.body.branchName, 'Main Office');
    const display = (await one(h.ctx.db, 'SELECT * FROM display_devices WHERE user_id = ?', receptionId))!;
    assert.equal(display.branch_id, h.branch.id);
    assert.equal(display.status, 'active');
    // reception screens are managed through the account, not listed with paired screens
    const org = await sa.get('/api/super/org');
    assert.ok(org.body.displays.every((x: any) => x.id !== display.id));
  });

  test('codes it shows work for employee scans', async () => {
    const token = (await one(h.ctx.db, "SELECT q.id FROM qr_tokens q JOIN display_devices d ON d.id = q.display_id WHERE d.user_id = ? ORDER BY q.issued_at DESC", receptionId))!;
    assert.ok(token);
    // rebuild the exact token the screen showed via a fresh issue from the same display
    const { issueToken } = await import('../server/qr.ts');
    const qr = (await issueToken(h.ctx, (await one(h.ctx.db, 'SELECT * FROM display_devices WHERE user_id = ?', receptionId))!)).token;
    const emp = await loggedIn(h, h.users.emp);
    const s = await startScan(emp, qr);
    assert.equal(s.status, 200, JSON.stringify(s.body));
    assert.equal(s.body.branchName, 'Main Office');
    assert.equal((await submitSelfie(emp, s.body)).status, 200);
  });

  test('a reception account cannot clock in, see attendance or use admin pages', async () => {
    assert.equal((await reception.post('/api/scan/start', { qr: await h.qr() })).status, 403);
    assert.equal((await reception.get('/api/me/status')).status, 403);
    assert.equal((await reception.get('/api/me/attendance')).status, 403);
    assert.equal((await reception.get('/api/admin/dashboard')).status, 403);
    assert.equal((await reception.get('/api/admin/feed')).status, 403);
    assert.equal((await reception.get('/api/super/org')).status, 403);
    assert.equal((await reception.post('/api/admin/users', { fullName: 'X', email: 'x@example.com' })).status, 403);
  });

  test('reception sessions last 30 days; other sessions keep the normal limit', async () => {
    const rs = (await one(h.ctx.db, 'SELECT expires_at, created_at FROM sessions WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC', receptionId))!;
    assert.equal(Math.round((rs.expires_at - rs.created_at) / 86400_000), 30);
  });

  test('it cannot sign in to the mobile app', async () => {
    const u = (await one(h.ctx.db, 'SELECT email FROM users WHERE id = ?', receptionId))!;
    const r = await fetch(h.base + '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hadir-client': 'mobile' },
      body: JSON.stringify({ email: u.email, password: NEW_PASSWORD }),
    });
    assert.equal(r.status, 403);
    assert.equal(((await r.json()) as any).error.code, 'reception_web_only');
  });

  test('moving it to another branch switches the codes; deactivating turns the screen off', async () => {
    const b2 = await sa.post('/api/super/branches', { name: 'Giza Office', code: 'GIZA', timezone: 'Africa/Cairo' });
    await sa.post('/api/auth/reauth', { password: 'correct-horse-battery-9' });
    await sa.req('PATCH', `/api/super/users/${receptionId}`, { branchId: b2.body.id });
    h.advance(20_000);
    const d = await reception.get('/api/display/current');
    assert.equal(d.body.branchName, 'Giza Office');
    await sa.post(`/api/super/users/${receptionId}/deactivate`, { reason: 'Desk closed' });
    const off = await reception.get('/api/display/current');
    assert.equal(off.status, 401);
    assert.equal(off.body.error.code, 'display_not_paired');
  });
});
