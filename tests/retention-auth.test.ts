import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { decryptField, totpAt } from '../server/crypto.ts';
import { all, one } from '../server/db.ts';
import { runRetention } from '../server/selfies.ts';
import { classifyCameraError } from '../public/js/camera.js';
import { clock, Client, loggedIn, setup, type Harness } from './helpers.ts';

let h: Harness;

before(async () => {
  h = await setup();
});
after(() => h.close());
beforeEach(async () => await h.ctx.limiter.clear());

function selfieFile(storageKey: string) {
  return path.join(h.ctx.config.selfieDir, storageKey.slice(0, 2), `${storageKey}.bin`);
}

describe('selfie retention', () => {
  test('expired selfies are deleted, files removed, legal holds kept, views refused', async () => {
    const emp = await loggedIn(h, h.users.emp);
    const emp2 = await loggedIn(h, h.users.emp2);
    h.setTime('2026-11-02', '09:00');
    await clock(h, emp);
    await clock(h, emp2);
    const [a, b] = await all(h.ctx.db, 'SELECT * FROM selfies ORDER BY user_id = ? DESC', h.users.emp.id);
    assert.ok(fs.existsSync(selfieFile(a.storage_key)));

    const sa = await loggedIn(h, h.users.superAdmin);
    const hold = await sa.post(`/api/super/selfies/${b.id}/legal-hold`, { hold: true, reason: 'Open HR investigation #42' });
    assert.equal(hold.status, 200);

    h.advance(29 * 86400_000);
    assert.equal((await runRetention(h.ctx)).deleted, 0, 'not yet expired at 29 days');
    h.advance(2 * 86400_000);
    assert.equal((await runRetention(h.ctx)).deleted, 1);

    const da = (await one(h.ctx.db, 'SELECT * FROM selfies WHERE id = ?', a.id))!;
    assert.ok(da.deleted_at);
    assert.equal(da.deleted_reason, 'retention_expired');
    assert.equal(fs.existsSync(selfieFile(a.storage_key)), false);
    assert.ok(fs.existsSync(selfieFile(b.storage_key)), 'legal hold keeps the file');
    assert.ok(await one(h.ctx.db, "SELECT 1 FROM audit_log WHERE action = 'selfie.retention_deleted'"));
    assert.ok(await one(h.ctx.db, "SELECT 1 FROM audit_log WHERE action = 'selfie.legal_hold_set'"));

    const view = await sa.get(`/api/admin/selfies/${a.id}`);
    assert.equal(view.status, 404);
    assert.equal(view.body.error.code, 'selfie_unavailable');
    // attendance record itself survives
    assert.ok(await one(h.ctx.db, 'SELECT 1 FROM attendance_events WHERE selfie_id = ?', a.id));

    // shortening retention applies on next run; releasing the hold allows deletion
    await sa.post(`/api/super/selfies/${b.id}/legal-hold`, { hold: false, reason: 'Investigation closed' });
    assert.equal((await runRetention(h.ctx)).deleted, 1);
    assert.equal(fs.existsSync(selfieFile(b.storage_key)), false);
  });
});

describe('authentication', () => {
  test('wrong passwords lock the account and raise an alert', async () => {
    const c = new Client(h.base);
    for (let i = 0; i < 5; i++) assert.equal((await c.login(h.users.night, 'wrong-password-123')).status, 401);
    const locked = await c.login(h.users.night);
    assert.equal(locked.status, 423);
    assert.ok(await one(h.ctx.db, "SELECT 1 FROM security_alerts WHERE type = 'account_locked' AND user_id = ?", h.users.night.id));
    h.advance(16 * 60_000);
    await h.ctx.limiter.clear();
    assert.equal((await c.login(h.users.night)).status, 200);
  });

  test('unknown accounts and wrong passwords give the same error', async () => {
    const c = new Client(h.base);
    const a = await c.post('/api/auth/login', { email: 'nobody@example.com', password: 'whatever-123456' });
    const b = await c.post('/api/auth/login', { email: h.users.emp.email, password: 'whatever-123456' });
    assert.deepEqual(a.body, b.body);
  });

  test('admins must enrol and use TOTP MFA when required', async () => {
    await h.settings({ require_mfa_for_admins: true });
    const c = new Client(h.base);
    const login = await c.login(h.users.reviewer);
    assert.equal(login.body.gate, 'mfa_enroll');
    assert.equal((await c.get('/api/admin/dashboard')).body.error.code, 'gate_mfa_enroll');
    const setupRes = await c.post('/api/auth/mfa/setup');
    assert.match(setupRes.body.qrSvg, /^<svg/);
    const user = (await one(h.ctx.db, 'SELECT * FROM users WHERE id = ?', h.users.reviewer.id))!;
    assert.notEqual(user.totp_secret_enc, setupRes.body.manualKey, 'secret is encrypted at rest');
    const secret = decryptField(h.ctx.config.fieldKey, user.totp_secret_enc, `totp:${user.id}`);
    const step = Math.floor(h.clock.t / 30000);
    assert.equal((await c.post('/api/auth/mfa/enable', { code: '000000' })).status, 401);
    const enabled = await c.post('/api/auth/mfa/enable', { code: totpAt(secret, step) });
    assert.equal(enabled.body.gate, 'ok');
    assert.equal((await c.get('/api/admin/dashboard')).status, 200);

    // next login needs a code; the same code cannot be replayed
    const c2 = new Client(h.base);
    const l2 = await c2.login(h.users.reviewer);
    assert.equal(l2.body.gate, 'mfa_pending');
    assert.equal((await c2.post('/api/auth/mfa/verify', { code: totpAt(secret, step) })).status, 401, 'replayed code');
    h.advance(30_000);
    const ok = await c2.post('/api/auth/mfa/verify', { code: totpAt(secret, step + 1) });
    assert.equal(ok.body.gate, 'ok');
    await h.settings({ require_mfa_for_admins: false });
  });

  test('idle sessions expire on the server', async () => {
    await h.settings({ session_idle_minutes: 30 });
    const c = await loggedIn(h, h.users.emp2);
    h.rawAdvance(31 * 60_000);
    const r = await c.get('/api/me');
    await h.settings({ session_idle_minutes: 720 });
    assert.equal(r.status, 401);
  });

  test('logout revokes the server-side session', async () => {
    const c = await loggedIn(h, h.users.emp2);
    const cookie = [...c.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    await c.post('/api/auth/logout');
    const res = await fetch(h.base + '/api/me', { headers: { cookie } });
    assert.equal(res.status, 401);
  });

  test('session cookies are HttpOnly and SameSite=Strict', async () => {
    const res = await fetch(h.base + '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: h.users.emp.email, password: 'correct-horse-battery-9' }),
    });
    for (const c of res.headers.getSetCookie()) {
      assert.match(c, /HttpOnly/);
      assert.match(c, /SameSite=Strict/);
    }
  });
});

describe('camera errors (client logic)', () => {
  test('permission denied and capture failures map to clear UI states', () => {
    assert.equal(classifyCameraError({ name: 'NotAllowedError' }), 'camera_denied');
    assert.equal(classifyCameraError({ name: 'SecurityError' }), 'camera_denied');
    assert.equal(classifyCameraError({ name: 'NotFoundError' }), 'camera_unavailable');
    assert.equal(classifyCameraError({ name: 'NotReadableError' }), 'camera_in_use');
    assert.equal(classifyCameraError({ name: 'OverconstrainedError' }), 'camera_unavailable');
    assert.equal(classifyCameraError(new Error('insecure')), 'capture_failed');
    assert.equal(classifyCameraError({ name: 'NoMediaDevices' }), 'camera_unsupported');
  });
});
