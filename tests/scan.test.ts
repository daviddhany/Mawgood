import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { all, one, run } from '../server/db.ts';
import { readSelfie } from '../server/selfies.ts';
import { Client, fakeJpeg, loggedIn, setup, startScan, submitSelfie, type Harness } from './helpers.ts';

let h: Harness;

before(async () => {
  h = await setup();
});
after(() => h.close());
beforeEach(async () => {
  h.advance(10 * 60_000);
  await h.ctx.limiter.clear();
});

describe('scan session binding', () => {
  test('duplicate concurrent selfie submissions record exactly one event', async () => {
    const c = await loggedIn(h, h.users.emp);
    const s = await startScan(c, await h.qr());
    const results = await Promise.all([submitSelfie(c, s.body), submitSelfie(c, s.body), submitSelfie(c, s.body)]);
    const statuses = results.map((r) => r.status).sort();
    assert.deepEqual(statuses, [200, 409, 409]);
    const events = await all(h.ctx.db, 'SELECT * FROM attendance_events WHERE scan_session_id = ?', s.body.scanSessionId);
    assert.equal(events.length, 1);
    // and a later resubmission is still refused
    const again = await submitSelfie(c, s.body);
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, 'scan_already_submitted');
  });

  test("another employee cannot complete someone else's scan session", async () => {
    const owner = await loggedIn(h, h.users.emp2);
    const attacker = await loggedIn(h, h.users.night);
    const s = await startScan(owner, await h.qr());
    const r = await submitSelfie(attacker, s.body); // even with the correct nonce
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, 'scan_session_not_found');
    const ok = await submitSelfie(owner, s.body);
    assert.equal(ok.status, 200);
  });

  test('wrong nonce, different login session or different device is a mismatch', async () => {
    h.advance(10 * 60_000);
    const c = await loggedIn(h, h.users.emp);
    const s = await startScan(c, await h.qr());
    const wrongNonce = await submitSelfie(c, { scanSessionId: s.body.scanSessionId, nonce: 'x'.repeat(43) });
    assert.equal(wrongNonce.status, 403);
    assert.equal(wrongNonce.body.error.code, 'scan_session_mismatch');
    const missingNonce = await c.req('POST', `/api/scan/${s.body.scanSessionId}/selfie`, undefined, { raw: fakeJpeg() });
    assert.equal(missingNonce.status, 403);

    // Same user, new browser (new device + new session) holding the nonce
    const other = await loggedIn(h, h.users.emp);
    const r = await submitSelfie(other, s.body);
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'scan_session_mismatch');
    assert.ok(await one(h.ctx.db, "SELECT 1 FROM audit_log WHERE action = 'scan.session_mismatch'"));
  });

  test('an expired scan session is rejected', async () => {
    h.advance(10 * 60_000);
    const c = await loggedIn(h, h.users.emp2);
    const s = await startScan(c, await h.qr());
    h.advance(121_000);
    const r = await submitSelfie(c, s.body);
    assert.equal(r.status, 410);
    assert.equal(r.body.error.code, 'scan_session_expired');
  });

  test('client-supplied identity and time are ignored', async () => {
    h.advance(10 * 60_000);
    const c = await loggedIn(h, h.users.night);
    const s = await c.post('/api/scan/start', { qr: await h.qr(), userId: h.users.emp.id, eventType: 'clock_out', serverTime: 0 });
    assert.equal(s.status, 200);
    const r = await submitSelfie(c, s.body);
    const ev = (await one(h.ctx.db, 'SELECT * FROM attendance_events WHERE scan_session_id = ?', s.body.scanSessionId))!;
    assert.equal(ev.user_id, h.users.night.id);
    assert.equal(ev.server_time, h.clock.t);
    assert.equal(r.body.serverTime, h.clock.t);
  });
});

describe('selfie capture', () => {
  test('invalid or missing images are rejected and can be retaken within the same scan', async () => {
    h.advance(10 * 60_000);
    const c = await loggedIn(h, h.users.emp);
    const s = await startScan(c, await h.qr());
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(5000)]);
    const bad = await submitSelfie(c, s.body, png);
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, 'selfie_invalid');
    const tiny = await submitSelfie(c, s.body, fakeJpeg(50, 50));
    assert.equal(tiny.body.error.code, 'selfie_invalid');
    const wrongType = await c.req('POST', `/api/scan/${s.body.scanSessionId}/selfie`, undefined, { raw: fakeJpeg(), headers: { 'x-scan-nonce': s.body.nonce, 'content-type': 'image/png' } });
    assert.equal(wrongType.body.error.code, 'selfie_missing');
    const good = await submitSelfie(c, s.body);
    assert.equal(good.status, 200);
  });

  test('stored selfies are encrypted, bound to the scan, and stripped of metadata', async () => {
    h.advance(10 * 60_000);
    const c = await loggedIn(h, h.users.emp2);
    const s = await startScan(c, await h.qr());
    const r = await submitSelfie(c, s.body, fakeJpeg(480, 640, true));
    assert.equal(r.status, 200);
    const selfie = (await one(h.ctx.db, 'SELECT * FROM selfies WHERE scan_session_id = ?', s.body.scanSessionId))!;
    assert.equal(selfie.user_id, h.users.emp2.id);
    const file = path.join(h.ctx.config.selfieDir, selfie.storage_key.slice(0, 2), `${selfie.storage_key}.bin`);
    const raw = fs.readFileSync(file);
    assert.equal(raw.includes(Buffer.from('JFIF')), false, 'file on disk must be encrypted');
    const plain = await readSelfie(h.ctx, selfie.id);
    assert.equal(plain.includes(Buffer.from('GPS-SECRET-LOCATION')), false, 'EXIF must be stripped');
    assert.equal(plain[0], 0xff);
  });

  test('camera denied: an exception is recorded and sent for review', async () => {
    h.advance(10 * 60_000);
    const c = await loggedIn(h, h.users.emp);
    const s = await startScan(c, await h.qr());
    const noNote = await c.post(`/api/scan/${s.body.scanSessionId}/exception`, { category: 'camera_denied' }, { headers: { 'x-scan-nonce': s.body.nonce } });
    assert.equal(noNote.status, 400);
    const r = await c.post(`/api/scan/${s.body.scanSessionId}/exception`, { category: 'camera_denied', note: 'Browser blocked the camera' }, { headers: { 'x-scan-nonce': s.body.nonce } });
    assert.equal(r.status, 200);
    assert.equal(r.body.result, 'pending_review');
    assert.equal(r.body.verificationStatus, 'exception');
    const ev = (await one(h.ctx.db, 'SELECT * FROM attendance_events WHERE scan_session_id = ?', s.body.scanSessionId))!;
    assert.equal(ev.exception_category, 'camera_denied');
    assert.equal(ev.selfie_id, null);
    const queue = await (await loggedIn(h, h.users.admin)).get('/api/admin/reviews');
    assert.ok(queue.body.items.some((i: any) => i.id === ev.id));
  });

  test('exceptions are refused when the organisation disables them', async () => {
    await h.settings({ allow_selfie_exceptions: false });
    h.advance(10 * 60_000);
    const c = await loggedIn(h, h.users.emp2);
    const s = await startScan(c, await h.qr());
    assert.equal(s.body.exceptionsAllowed, false);
    const r = await c.post(`/api/scan/${s.body.scanSessionId}/exception`, { category: 'capture_failed', note: 'Camera froze twice' }, { headers: { 'x-scan-nonce': s.body.nonce } });
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'exception_not_allowed');
    // standing exemption only for exempt users
    const se = await c.post(`/api/scan/${s.body.scanSessionId}/exception`, { category: 'standing_exemption' }, { headers: { 'x-scan-nonce': s.body.nonce } });
    assert.equal(se.status, 403);
    await h.settings({ allow_selfie_exceptions: true });
  });

  test('scanning requires acknowledging the photo notice', async () => {
    const id = h.users.night.id;
    await run(h.ctx.db, 'UPDATE users SET notice_ack_at = NULL WHERE id = ?', id);
    const c = await loggedIn(h, h.users.night);
    const r = await startScan(c, await h.qr());
    assert.equal(r.body.error.code, 'notice_required');
    await c.post('/api/me/notice-ack');
    const ok = await startScan(c, await h.qr());
    assert.equal(ok.status, 200);
  });

  test('a new, untrusted device sends the scan for review', async () => {
    h.advance(10 * 60_000);
    const c = new Client(h.base); // fresh browser: emp already has a trusted device from earlier logins
    await c.login(h.users.emp);
    const s = await startScan(c, await h.qr());
    const r = await submitSelfie(c, s.body);
    assert.equal(r.body.result, 'pending_review');
    assert.ok(r.body.reviewReasons.includes('untrusted_device'));
  });
});
