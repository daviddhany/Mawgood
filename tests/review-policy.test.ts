import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { one } from '../server/db.ts';
import { clock, Client, loggedIn, setup, startScan, type Harness } from './helpers.ts';

let h: Harness;
let admin: Client;
let reviewer: Client;

before(async () => {
  h = await setup();
  await h.settings({ scan_review_policy: 'auto' });
  admin = await loggedIn(h, h.users.admin);
  reviewer = await loggedIn(h, h.users.reviewer);
});
after(() => h.close());
beforeEach(async () => {
  h.advance(10 * 60_000);
  await h.ctx.limiter.clear();
});

describe('automatic acceptance', () => {
  test('a flagged scan is recorded without Admin approval and keeps its risk signals', async () => {
    const c = await loggedIn(h, h.users.emp);
    await clock(h, c); // first device: trusted
    h.advance(10 * 60_000);
    const fresh = new Client(h.base); // second device: untrusted
    await fresh.login(h.users.emp);
    const r = await clock(h, fresh);
    assert.equal(r.status, 200);
    assert.equal(r.body.result, 'recorded');
    assert.equal(r.body.verificationStatus, 'captured');
    assert.ok(r.body.reviewReasons.includes('untrusted_device'));
    const queue = await admin.get('/api/admin/reviews');
    assert.equal(queue.body.items.length, 0);
    const dash = await admin.get('/api/admin/dashboard');
    assert.equal(dash.body.counts.pendingReviews, 0);
  });

  test('a scan without a photo is recorded too, and noted as an exception', async () => {
    const c = await loggedIn(h, h.users.emp2);
    const s = await startScan(c, await h.qr());
    const r = await c.post(`/api/scan/${s.body.scanSessionId}/exception`, { category: 'camera_denied', note: 'Camera blocked by phone' }, { headers: { 'x-scan-nonce': s.body.nonce } });
    assert.equal(r.body.result, 'recorded');
    assert.equal(r.body.verificationStatus, 'exception');
    assert.equal((await admin.get('/api/admin/reviews')).body.items.length, 0);
  });

  test('an Admin can still reject an accepted scan, with a reason', async () => {
    const ev = (await one(h.ctx.db, "SELECT id FROM attendance_events WHERE user_id = ? AND verification_status = 'captured' ORDER BY server_time DESC", h.users.emp.id))!;
    const r = await reviewer.post(`/api/admin/events/${ev.id}/review`, { decision: 'rejected', reason: 'Not the employee in the photo' });
    assert.equal(r.status, 200);
    assert.equal((await one(h.ctx.db, 'SELECT verification_status FROM attendance_events WHERE id = ?', ev.id))!.verification_status, 'rejected');
  });

  test('switching back to manual sends flagged scans to the queue again', async () => {
    await h.settings({ scan_review_policy: 'manual' });
    const fresh = new Client(h.base);
    await fresh.login(h.users.emp2);
    const r = await clock(h, fresh);
    await h.settings({ scan_review_policy: 'auto' });
    assert.equal(r.body.result, 'pending_review');
  });
});

describe('attendance feed', () => {
  test('lists name, time and photo for authorised reviewers', async () => {
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(h.clock.t));
    const feed = await reviewer.get(`/api/admin/feed?date=${date}`);
    assert.equal(feed.status, 200);
    assert.equal(feed.body.canViewSelfies, true);
    const item = feed.body.items.find((i: any) => i.hasSelfie);
    assert.ok(item.employeeName && item.serverTime && item.eventType);
    assert.ok(item.selfieId);
    const photo = await reviewer.get(`/api/admin/selfies/${item.selfieId}`);
    assert.equal(photo.headers.get('content-type'), 'image/jpeg');
    assert.ok(await one(h.ctx.db, "SELECT 1 FROM audit_log WHERE action = 'selfie.viewed' AND actor_id = ? AND target_id = ?", h.users.reviewer.id, item.selfieId));
  });

  test('non-reviewer Admins see the feed without photo ids; employees cannot see it', async () => {
    const feed = await admin.get('/api/admin/feed');
    assert.equal(feed.body.canViewSelfies, false);
    assert.ok(feed.body.items.length > 0);
    assert.ok(feed.body.items.every((i: any) => i.selfieId === null));
    const emp = await loggedIn(h, h.users.night);
    assert.equal((await emp.get('/api/admin/feed')).status, 403);
  });

  test('"after" returns only newer scans, for live refresh', async () => {
    const feed = await admin.get('/api/admin/feed');
    const newest = Math.max(...feed.body.items.map((i: any) => i.serverTime));
    const none = await admin.get(`/api/admin/feed?after=${newest}`);
    assert.equal(none.body.items.length, 0);
  });
});
