import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { one, run } from '../server/db.ts';
import { fakeJpeg, PASSWORD, setup, type Harness } from './helpers.ts';

let h: Harness;

before(async () => {
  h = await setup();
});
after(() => h.close());
beforeEach(async () => {
  h.advance(10 * 60_000);
  await h.ctx.limiter.clear();
});

const UA = 'HadirMobile/1.0 (android)';

/** Mimics the Expo app: no cookies, Bearer session token, device token header. */
class MobileClient {
  session = '';
  device = '';
  base: string;
  constructor(base: string) {
    this.base = base;
  }
  async req(method: string, p: string, body?: unknown, opts: { raw?: Buffer; headers?: Record<string, string> } = {}) {
    const headers: Record<string, string> = { 'x-hadir-client': 'mobile', 'user-agent': UA, ...(opts.headers ?? {}) };
    if (this.session) headers.authorization = `Bearer ${this.session}`;
    if (this.device) headers['x-device-token'] = this.device;
    let payload: any;
    if (opts.raw) {
      payload = opts.raw;
      headers['content-type'] = 'image/jpeg';
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      headers['content-type'] = 'application/json';
    }
    const res = await fetch(this.base + p, { method, headers, body: payload });
    return { status: res.status, body: (await res.json()) as any, cookies: res.headers.getSetCookie() };
  }
  async login(email: string, password = PASSWORD) {
    const r = await this.req('POST', '/api/auth/login', { email, password });
    if (r.status === 200) {
      this.session = r.body.sessionToken;
      this.device = r.body.deviceToken;
    }
    return r;
  }
}

describe('mobile app authentication', () => {
  test('login returns tokens instead of setting cookies', async () => {
    const m = new MobileClient(h.base);
    const r = await m.login(h.users.emp.email);
    assert.equal(r.status, 200);
    assert.match(r.body.sessionToken, /^[A-Za-z0-9_-]{43}$/);
    assert.match(r.body.deviceToken, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(r.cookies, []);
    const dev = (await one(h.ctx.db, 'SELECT label FROM devices WHERE user_id = ? ORDER BY first_seen_at DESC', h.users.emp.id))!;
    assert.equal(dev.label, 'Mawgood app on Android');
    // web logins never receive tokens in the body
    const web = await fetch(h.base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: h.users.emp2.email, password: PASSWORD }) });
    const body = (await web.json()) as any;
    assert.equal(body.sessionToken, undefined);
  });

  test('Bearer requests work without a CSRF token; bad tokens are refused', async () => {
    const m = new MobileClient(h.base);
    await m.login(h.users.emp.email);
    assert.equal((await m.req('POST', '/api/me/notice-ack', {})).status, 200);
    const bad = new MobileClient(h.base);
    bad.session = 'x'.repeat(43);
    assert.equal((await bad.req('GET', '/api/me/status')).status, 401);
  });

  test('the same device token is reused across logins and stays trusted', async () => {
    const m = new MobileClient(h.base);
    await m.login(h.users.night.email);
    const first = m.device;
    m.session = '';
    await m.login(h.users.night.email);
    assert.equal(m.device, first);
    const rows = (await one(h.ctx.db, 'SELECT COUNT(*) AS n FROM devices WHERE user_id = ?', h.users.night.id))!;
    assert.equal(rows.n, 1);
  });

  test('full scan with Bearer auth, and device binding is enforced', async () => {
    const m = new MobileClient(h.base);
    await m.login(h.users.night.email);
    const s = await m.req('POST', '/api/scan/start', { qr: await h.qr() });
    assert.equal(s.status, 200, JSON.stringify(s.body));

    const other = new MobileClient(h.base);
    other.session = m.session;
    other.device = 'y'.repeat(43); // stolen session token used from another device
    const stolen = await other.req('POST', `/api/scan/${s.body.scanSessionId}/selfie`, undefined, { raw: fakeJpeg(), headers: { 'x-scan-nonce': s.body.nonce } });
    assert.equal(stolen.status, 403);
    assert.equal(stolen.body.error.code, 'scan_session_mismatch');

    const ok = await m.req('POST', `/api/scan/${s.body.scanSessionId}/selfie`, undefined, { raw: fakeJpeg(), headers: { 'x-scan-nonce': s.body.nonce } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.eventType, 'clock_in');
  });

  test('a location the OS reports as mocked is flagged for review', async () => {
    await run(h.ctx.db, 'UPDATE branches SET geofence_enabled = 1, geofence_radius_m = 200 WHERE id = ?', h.branch.id);
    const m = new MobileClient(h.base);
    await m.login(h.users.emp.email);
    const s = await m.req('POST', '/api/scan/start', { qr: await h.qr(), location: { lat: 30.0444, lng: 31.2357, accuracy: 15, mocked: true } });
    await run(h.ctx.db, 'UPDATE branches SET geofence_enabled = 0 WHERE id = ?', h.branch.id);
    assert.equal(s.status, 200, JSON.stringify(s.body));
    const row = (await one(h.ctx.db, 'SELECT risk_flags, location_status, distance_m FROM scan_sessions WHERE id = ?', s.body.scanSessionId))!;
    assert.ok(JSON.parse(row.risk_flags).includes('location_mocked'));
    assert.equal(row.location_status, 'mocked');
    assert.equal(row.distance_m, 0);
  });

  test('logout revokes the Bearer session', async () => {
    const m = new MobileClient(h.base);
    await m.login(h.users.emp2.email);
    await m.req('POST', '/api/auth/logout', {});
    assert.equal((await m.req('GET', '/api/me')).status, 401);
  });
});
