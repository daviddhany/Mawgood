import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { one, run } from '../server/db.ts';
import { clock, fakeJpeg, loggedIn, setup, startScan, submitSelfie, type Client, type Harness } from './helpers.ts';

let h: Harness;
let emp: Client;
let emp2: Client;

before(async () => {
  h = await setup();
  emp = await loggedIn(h, h.users.emp);
  emp2 = await loggedIn(h, h.users.emp2);
});
after(() => h.close());
beforeEach(async () => {
  h.advance(10 * 60_000); // move past repeat-scan interval and any previous QR window
  await h.ctx.limiter.clear();
  await run(h.ctx.db, 'DELETE FROM scan_failures');
  await run(h.ctx.db, 'UPDATE sessions SET reauth_required = 0');
});

describe('QR token validation', () => {
  test('rejects an expired token', async () => {
    const qr = await h.qr();
    h.advance(21_000); // 15s display + 5s grace
    const r = await startScan(emp, qr);
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'qr_expired');
  });

  test('accepts the previous token during the refresh grace window', async () => {
    const qr = await h.qr();
    h.advance(7_000); // 5 s codes: the display has moved on, the 5 s grace still covers it
    assert.notEqual(await h.qr(), qr);
    const r = await startScan(emp, qr);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await emp.post(`/api/scan/${r.body.scanSessionId}/cancel`, {}, { headers: { 'x-scan-nonce': r.body.nonce } });
  });

  test('rejects malformed, forged and unknown tokens', async () => {
    await h.settings({ failed_scan_alert_threshold: 50 });
    const good = await h.qr();
    const [prefix, id, exp, sig] = good.split('.');
    const cases = [
      'hello',
      '',
      `${prefix}.${id}.${exp}.${'A'.repeat(22)}`, // bad signature
      `${prefix}.${'B'.repeat(22)}.${exp}.${sig}`, // signature does not match id
      `${prefix}.${id}.${(parseInt(exp, 36) + 1000).toString(36)}.${sig}`, // extended expiry
      good + 'x',
    ];
    for (const qr of cases) {
      const r = await startScan(emp, qr);
      assert.equal(r.status, 400, qr);
      assert.equal(r.body.error.code, 'qr_invalid', qr);
    }
    // non-string payloads
    const r = await emp.post('/api/scan/start', { qr: { $ne: null } });
    assert.equal(r.body.error.code, 'qr_invalid');
    await h.settings({ failed_scan_alert_threshold: 5 });
  });

  test('rejects tokens from a revoked display', async () => {
    const qr = await h.qr();
    await run(h.ctx.db, "UPDATE display_devices SET status = 'revoked' WHERE id = ?", h.display.id);
    const r = await startScan(emp, qr);
    await run(h.ctx.db, "UPDATE display_devices SET status = 'active' WHERE id = ?", h.display.id);
    assert.equal(r.body.error.code, 'qr_invalid');
  });

  test('the same employee cannot reuse a token', async () => {
    const qr = await h.qr();
    const first = await startScan(emp, qr);
    assert.equal(first.status, 200);
    await emp.post(`/api/scan/${first.body.scanSessionId}/cancel`, {}, { headers: { 'x-scan-nonce': first.body.nonce } });
    const second = await startScan(emp, qr);
    assert.equal(second.status, 409);
    assert.equal(second.body.error.code, 'qr_reused');
  });

  test('a token can be shared by several employees unless the branch requires single use', async () => {
    const qr = await h.qr();
    const a = await startScan(emp, qr);
    const b = await startScan(emp2, qr);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    for (const [c, s] of [[emp, a], [emp2, b]] as const) await c.post(`/api/scan/${s.body.scanSessionId}/cancel`, {}, { headers: { 'x-scan-nonce': s.body.nonce } });

    h.advance(20_000);
    await run(h.ctx.db, 'UPDATE branches SET qr_single_use = 1 WHERE id = ?', h.branch.id);
    const single = await h.qr();
    const c1 = await startScan(emp, single);
    const c2 = await startScan(emp2, single);
    await run(h.ctx.db, 'UPDATE branches SET qr_single_use = 0 WHERE id = ?', h.branch.id);
    assert.equal(c1.status, 200);
    assert.equal(c2.status, 400);
    assert.equal(c2.body.error.code, 'qr_used');
    // the display issues a fresh code once the single-use one is consumed
    assert.notEqual(await h.qr(), single);
    await emp.post(`/api/scan/${c1.body.scanSessionId}/cancel`, {}, { headers: { 'x-scan-nonce': c1.body.nonce } });
  });

  test('repeated invalid scans raise an alert and require reauthentication', async () => {
    const c = await loggedIn(h, h.users.night);
    for (let i = 0; i < 5; i++) await startScan(c, 'not-a-code');
    const alert = await one(h.ctx.db, "SELECT * FROM security_alerts WHERE type = 'repeated_failed_scans' AND user_id = ?", h.users.night.id);
    assert.ok(alert);
    const blocked = await startScan(c, await h.qr());
    assert.equal(blocked.status, 401);
    assert.equal(blocked.body.error.code, 'reauth_required');
    const re = await c.post('/api/auth/reauth', { password: 'correct-horse-battery-9' });
    assert.equal(re.status, 200);
    h.advance(11 * 60_000);
    const ok = await startScan(c, await h.qr());
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });

  test('codes rotate every 5 seconds and there is no pairing code route', async () => {
    const { getSettings } = await import('../server/settings.ts');
    assert.equal((await getSettings(h.ctx)).qr_refresh_seconds, 5);
    const a = await h.qr();
    h.advance(5_000);
    assert.notEqual(await h.qr(), a);
    const pair = await emp.post('/api/display/pair', { code: 'ABCDE-FGHJK' });
    assert.equal(pair.status, 404);
  });

  test('the QR screen needs a signed-in reception account', async () => {
    const anon = await emp.get('/api/display/current');
    assert.equal(anon.status, 401);
    assert.equal(anon.body.error.code, 'display_sign_in_required');
  });
});

describe('end-to-end smoke', () => {
  test('a full scan records clock-in', async () => {
    const r = await clock(h, emp);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.eventType, 'clock_in');
    // submitting another selfie against a fresh scan still binds correctly
    h.advance(10 * 60_000);
    const s = await startScan(emp, await h.qr());
    assert.equal(s.body.eventType, 'clock_out');
    const done = await submitSelfie(emp, s.body, fakeJpeg());
    assert.equal(done.status, 200);
  });
});
