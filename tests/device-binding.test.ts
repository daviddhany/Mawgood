import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { hashPassword, newId } from '../server/crypto.ts';
import { all, one, run, type Row } from '../server/db.ts';
import { canonicalRequest } from '../server/devicekeys.ts';
import { Client, fakeJpeg, loggedIn, PASSWORD, setup, type Harness, type Res } from './helpers.ts';

let h: Harness;
let seq = 100;

before(async () => {
  h = await setup();
  await h.settings({ device_binding: 'required', single_session: false });
});
after(() => h.close());
beforeEach(async () => {
  h.advance(10 * 60_000);
  await h.ctx.limiter.clear();
});

async function newEmployee(): Promise<Row> {
  const id = newId();
  const num = `K${seq++}`;
  const now = h.clock.t;
  await run(
    h.ctx.db,
    `INSERT INTO users (id, employee_number, email, full_name, role, password_hash, branch_id, schedule_id, notice_ack_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'employee', ?, ?, ?, ?, ?, ?)`,
    id,
    num,
    `${num.toLowerCase()}@example.com`,
    `Employee ${num}`,
    await hashPassword(PASSWORD, 1024),
    h.branch.id,
    h.schedule.id,
    now,
    now,
    now,
  );
  return (await one(h.ctx.db, 'SELECT * FROM users WHERE id = ?', id))!;
}

/** A phone: its own browser-like client and a P-256 key pair whose private key stays here. */
class Phone {
  c: Client;
  user: Row;
  priv: KeyObject;
  publicKey: string;
  deviceId: string;
  constructor(user: Row) {
    this.c = new Client(h.base);
    this.user = user;
    const kp = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    this.priv = kp.privateKey;
    const spki = kp.publicKey.export({ format: 'der', type: 'spki' });
    this.publicKey = spki.toString('base64');
    this.deviceId = createHash('sha256').update(spki).digest('base64url');
  }
  static async signedIn(user: Row) {
    const p = new Phone(user);
    const r = await p.c.login(user);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return p;
  }
  idHeader() {
    return { 'x-device-id': this.deviceId };
  }
  sign(method: string, path: string, body: Buffer, challenge: string, opts: { key?: KeyObject; ts?: number; deviceId?: string } = {}) {
    const ts = opts.ts ?? h.clock.t;
    const deviceId = opts.deviceId ?? this.deviceId;
    const msg = canonicalRequest({ method, path: `/api${path}`, userId: this.user.id, deviceId, challenge, timestamp: ts, bodyHash: createHash('sha256').update(body).digest('hex') });
    const signature = cryptoSign('sha256', Buffer.from(msg), opts.key ?? this.priv).toString('base64');
    return { 'x-device-id': deviceId, 'x-device-challenge': challenge, 'x-device-timestamp': String(ts), 'x-device-signature': signature };
  }
  async challenge(purpose: 'request' | 'register' | 'replace' = 'request'): Promise<Res> {
    return this.c.post('/api/devices/challenge', { purpose }, { headers: this.idHeader() });
  }
  async signedJson(path: string, body: unknown, challenge: string, opts: Parameters<Phone['sign']>[4] = {}): Promise<Res> {
    return this.c.post(`/api${path}`, body, { headers: this.sign('POST', path, Buffer.from(JSON.stringify(body)), challenge, opts) });
  }
  meta() {
    return { publicKey: this.publicKey, platform: 'android', deviceModel: 'Test Phone', osVersion: '15', appVersion: '1.1.0', hardwareBacked: true };
  }
  async register(): Promise<Res> {
    const ch = await this.challenge('register');
    return this.signedJson('/devices/register-first', this.meta(), ch.body.challenge);
  }
  async requestReplacement(reason = 'My old phone broke'): Promise<Res> {
    const ch = await this.challenge('replace');
    return this.signedJson('/devices/replacement-request', { ...this.meta(), reason }, ch.body.challenge);
  }
  async status(): Promise<any> {
    return (await this.c.req('GET', '/api/devices/me', undefined, { headers: this.idHeader() })).body;
  }
  async startScan(): Promise<Res> {
    const ch = await this.challenge();
    if (ch.status !== 200) return ch;
    return this.signedJson('/scan/start', { qr: await h.qr() }, ch.body.challenge);
  }
  /** Full signed clock-in/out: signed start, then the selfie signed with the challenge start returned. */
  async clock(): Promise<Res> {
    const s = await this.startScan();
    if (s.status !== 200) return s;
    const jpeg = fakeJpeg();
    const path = `/scan/${s.body.scanSessionId}/selfie`;
    return this.c.req('POST', `/api${path}`, undefined, { raw: jpeg, headers: { 'x-scan-nonce': s.body.nonce, ...this.sign('POST', path, jpeg, s.body.deviceChallenge.challenge) } });
  }
}

const devicesOf = (userId: string) => all(h.ctx.db, 'SELECT * FROM employee_devices WHERE user_id = ? ORDER BY registered_at', userId);
const approvedCount = async (userId: string) => Number((await one(h.ctx.db, "SELECT COUNT(*) AS n FROM employee_devices WHERE user_id = ? AND status = 'approved'", userId))!.n);
const audited = (action: string) => one(h.ctx.db, 'SELECT * FROM audit_log WHERE action = ? ORDER BY at DESC LIMIT 1', action);

describe('first device', () => {
  test('is approved automatically, needs no Admin task, and can clock in and out', async () => {
    const u = await newEmployee();
    const phone = await Phone.signedIn(u);
    assert.equal((await phone.status()).state, 'unregistered');
    const r = await phone.register();
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.device.status, 'approved');
    assert.equal(r.body.device.registrationType, 'first_device_automatic');
    assert.equal((await phone.status()).state, 'approved');
    assert.equal((await one(h.ctx.db, 'SELECT active_device_key_id FROM users WHERE id = ?', u.id))!.active_device_key_id, r.body.device.id);
    // No approval task or notification for Admins.
    assert.equal(await one(h.ctx.db, 'SELECT 1 FROM device_replacement_requests WHERE user_id = ?', u.id), undefined);
    assert.equal(await one(h.ctx.db, "SELECT 1 FROM security_alerts WHERE user_id = ? AND type = 'device_replacement_requested'", u.id), undefined);
    assert.ok(await audited('device.first_registration_auto_approved'));

    const inRes = await phone.clock();
    assert.equal(inRes.status, 200, JSON.stringify(inRes.body));
    assert.equal(inRes.body.eventType, 'clock_in');
    h.advance(6 * 3600_000);
    const outRes = await phone.clock();
    assert.equal(outRes.status, 200, JSON.stringify(outRes.body));
    assert.equal(outRes.body.eventType, 'clock_out');
  });

  test('registering the same phone again does not create a duplicate', async () => {
    const u = await newEmployee();
    const phone = await Phone.signedIn(u);
    assert.equal((await phone.register()).status, 200);
    assert.equal((await phone.register()).status, 200);
    assert.equal((await devicesOf(u.id)).length, 1);
  });

  test('two phones registering at the same moment: exactly one wins', async () => {
    const u = await newEmployee();
    const a = await Phone.signedIn(u);
    const b = await Phone.signedIn(u);
    const [ca, cb] = await Promise.all([a.challenge('register'), b.challenge('register')]);
    const results = await Promise.all([a.signedJson('/devices/register-first', a.meta(), ca.body.challenge), b.signedJson('/devices/register-first', b.meta(), cb.body.challenge)]);
    assert.deepEqual(results.map((x) => x.status).sort(), [200, 409]);
    assert.equal(await approvedCount(u.id), 1);
  });
});

describe('another phone', () => {
  test('cannot become approved or clock in with the password alone', async () => {
    const u = await newEmployee();
    const own = await Phone.signedIn(u);
    await own.register();
    const other = await Phone.signedIn(u);
    assert.equal((await other.status()).state, 'other_device');
    const reg = await other.register();
    assert.equal(reg.status, 409);
    assert.equal(reg.body.error.code, 'device_already_registered');
    assert.equal((await other.challenge()).status, 403);
    // Unsigned, and signed with its own (unapproved) key: both refused.
    const unsigned = await other.c.post('/api/scan/start', { qr: await h.qr() });
    assert.equal(unsigned.body.error.code, 'device_signature_required');
    const ownCh = await own.challenge();
    const forged = await other.signedJson('/scan/start', { qr: await h.qr() }, ownCh.body.challenge);
    assert.equal(forged.status, 403);
    assert.equal(forged.body.error.code, 'device_not_approved');
    assert.equal(await approvedCount(u.id), 1);
    assert.equal((await devicesOf(u.id)).length, 1);
  });

  test('signing in with the app on another phone is recorded', async () => {
    const u = await newEmployee();
    const own = await Phone.signedIn(u);
    await own.register();
    const other = new Phone(u);
    await other.c.post('/api/auth/login', { email: u.email, password: PASSWORD }, { headers: other.idHeader() });
    const row = await one(h.ctx.db, "SELECT * FROM audit_log WHERE action = 'device.unauthorized_login' AND actor_id = ?", u.id);
    assert.ok(row);
  });
});

describe('replacement', () => {
  test('pending request keeps the old phone working; approval swaps them atomically', async () => {
    const u = await newEmployee();
    const old = await Phone.signedIn(u);
    await old.register();
    const fresh = await Phone.signedIn(u);
    const req = await fresh.requestReplacement();
    assert.equal(req.status, 200, JSON.stringify(req.body));
    assert.equal((await fresh.status()).state, 'pending');
    assert.ok(await one(h.ctx.db, "SELECT 1 FROM security_alerts WHERE user_id = ? AND type = 'device_replacement_requested'", u.id));
    // The old phone still clocks in while the request waits.
    assert.equal((await old.clock()).status, 200);
    assert.equal((await fresh.startScan()).status, 403);

    const admin = await loggedIn(h, h.users.admin);
    const list = await admin.get('/api/admin/device-requests');
    const item = list.body.requests.find((q: any) => q.userId === u.id);
    assert.ok(item);
    const ok = await admin.post(`/api/admin/device-requests/${item.id}/approve`, { reason: 'Checked ID at HR' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));

    const rows = await devicesOf(u.id);
    const oldRow = rows.find((d) => d.device_id === old.deviceId)!;
    const newRow = rows.find((d) => d.device_id === fresh.deviceId)!;
    assert.equal(oldRow.status, 'replaced');
    assert.equal(oldRow.replaced_by_device_id, newRow.id);
    assert.equal(newRow.status, 'approved');
    assert.equal(newRow.registration_type, 'admin_approved_replacement');
    assert.equal(newRow.approved_by, h.users.admin.id);
    const log = (await audited('device.replacement_approved'))!;
    assert.equal(log.actor_id, h.users.admin.id);

    // Old phone: signed out, and can't authenticate even after signing in again.
    assert.equal((await old.c.get('/api/me')).status, 401);
    await old.c.login(u);
    assert.equal((await old.status()).state, 'revoked');
    assert.equal((await old.challenge()).status, 403);
    // New phone: kept signed in and can clock.
    h.advance(6 * 3600_000);
    const r = await fresh.clock();
    assert.equal(r.status, 200, JSON.stringify(r.body));
  });

  test('rejection keeps the old phone approved and tells the new one why', async () => {
    const u = await newEmployee();
    const old = await Phone.signedIn(u);
    await old.register();
    const fresh = await Phone.signedIn(u);
    await fresh.requestReplacement();
    const admin = await loggedIn(h, h.users.admin);
    const item = (await admin.get('/api/admin/device-requests')).body.requests.find((q: any) => q.userId === u.id);
    assert.equal((await admin.post(`/api/admin/device-requests/${item.id}/reject`, {})).status, 400, 'reason required');
    assert.equal((await admin.post(`/api/admin/device-requests/${item.id}/reject`, { reason: 'Not the employee in person' })).status, 200);
    const s = await fresh.status();
    assert.equal(s.state, 'rejected');
    assert.equal(s.rejectionReason, 'Not the employee in person');
    assert.equal((await old.status()).state, 'approved');
    assert.equal((await old.clock()).status, 200);
    assert.equal(await approvedCount(u.id), 1);
    assert.ok(await audited('device.replacement_rejected'));
  });

  test('two Admins approving at once cannot create two approved devices', async () => {
    const u = await newEmployee();
    const old = await Phone.signedIn(u);
    await old.register();
    const fresh = await Phone.signedIn(u);
    await fresh.requestReplacement();
    const a1 = await loggedIn(h, h.users.admin);
    const a2 = await loggedIn(h, h.users.reviewer);
    const item = (await a1.get('/api/admin/device-requests')).body.requests.find((q: any) => q.userId === u.id);
    const results = await Promise.all([a1.post(`/api/admin/device-requests/${item.id}/approve`, {}), a2.post(`/api/admin/device-requests/${item.id}/approve`, {})]);
    assert.deepEqual(results.map((x) => x.status).sort(), [200, 409]);
    assert.equal(await approvedCount(u.id), 1);
  });

  test('only one pending request at a time, and a first device must register instead', async () => {
    const u = await newEmployee();
    const first = await Phone.signedIn(u);
    const early = await first.requestReplacement();
    assert.equal(early.body.error.code, 'device_first_registration_available');
    await first.register();
    const b = await Phone.signedIn(u);
    const c = await Phone.signedIn(u);
    assert.equal((await b.requestReplacement()).status, 200);
    const second = await c.requestReplacement();
    assert.equal(second.body.error.code, 'device_replacement_pending');
    // A second register-first while pending is still refused.
    assert.equal((await c.register()).status, 409);
  });

  test('a lost phone: revoked by an Admin, and the next phone still needs approval', async () => {
    const u = await newEmployee();
    const lost = await Phone.signedIn(u);
    await lost.register();
    const admin = await loggedIn(h, h.users.admin);
    const dev = (await devicesOf(u.id))[0];
    assert.equal((await admin.post(`/api/admin/device-keys/${dev.id}/revoke`, { reason: 'Phone stolen' })).status, 200);
    assert.equal((await lost.c.get('/api/me')).status, 401);
    assert.ok(await audited('device.revoked'));

    const next = await Phone.signedIn(u);
    assert.equal((await next.status()).state, 'no_active_device');
    const reg = await next.register();
    assert.equal(reg.body.error.code, 'device_replacement_required');
    assert.equal((await next.requestReplacement('Phone stolen, new one')).status, 200);
    const item = (await admin.get('/api/admin/device-requests')).body.requests.find((q: any) => q.userId === u.id);
    assert.equal(item.oldDevice, null);
    assert.equal((await admin.post(`/api/admin/device-requests/${item.id}/approve`, {})).status, 200);
    assert.equal((await next.clock()).status, 200);

    // The revoked phone stays out.
    await lost.c.login(u);
    const sig = await lost.c.post('/api/scan/start', { qr: await h.qr() }, { headers: lost.sign('POST', '/scan/start', Buffer.from(JSON.stringify({ qr: 'x' })), 'A'.repeat(43)) });
    assert.equal(sig.body.error.code, 'device_revoked');
  });

  test('Admins only manage employee devices, never Admins', async () => {
    const admin = await loggedIn(h, h.users.admin);
    const hist = await admin.get(`/api/admin/device-keys/user/${h.users.reviewer.id}`);
    assert.equal(hist.status, 200);
    assert.equal(hist.body.canManage, false);
    const list = await admin.get('/api/admin/device-keys?status=all');
    assert.ok(list.body.devices.every((d: any) => d.employeeNumber !== 'A002'));
  });
});

describe('signatures', () => {
  let u: Row;
  let phone: Phone;
  before(async () => {
    u = await newEmployee();
    phone = await Phone.signedIn(u);
    await phone.register();
  });

  const code = (r: Res) => r.body?.error?.code;

  test('a signature from another key is rejected', async () => {
    const ch = await phone.challenge();
    const other = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
    const r = await phone.signedJson('/scan/start', { qr: await h.qr() }, ch.body.challenge, { key: other });
    assert.equal(code(r), 'device_signature_invalid');
    assert.ok(await audited('device.invalid_signature'));
  });

  test('a modified body is rejected', async () => {
    const ch = await phone.challenge();
    const qr = await h.qr();
    const headers = phone.sign('POST', '/scan/start', Buffer.from(JSON.stringify({ qr: 'something-else' })), ch.body.challenge);
    const r = await phone.c.post('/api/scan/start', { qr }, { headers });
    assert.equal(code(r), 'device_signature_invalid');
  });

  test('a different path or method is rejected', async () => {
    const ch = await phone.challenge();
    const body = { qr: await h.qr() };
    const headers = phone.sign('POST', '/devices/register-first', Buffer.from(JSON.stringify(body)), ch.body.challenge);
    assert.equal(code(await phone.c.post('/api/scan/start', body, { headers })), 'device_signature_invalid');
  });

  test('an expired challenge is rejected', async () => {
    const ch = await phone.challenge();
    h.advance(61_000);
    const r = await phone.signedJson('/scan/start', { qr: await h.qr() }, ch.body.challenge);
    assert.equal(code(r), 'device_challenge_expired');
  });

  test('a replayed request is rejected', async () => {
    const ch = await phone.challenge();
    const body = { qr: await h.qr() };
    const headers = phone.sign('POST', '/scan/start', Buffer.from(JSON.stringify(body)), ch.body.challenge);
    const first = await phone.c.post('/api/scan/start', body, { headers });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    await phone.c.post(`/api/scan/${first.body.scanSessionId}/cancel`, {}, { headers: { 'x-scan-nonce': first.body.nonce } });
    const again = await phone.c.post('/api/scan/start', body, { headers });
    assert.equal(code(again), 'device_challenge_replayed');
    assert.ok(await audited('device.replay_attack_detected'));
  });

  test('the same challenge used twice at once: at most one succeeds', async () => {
    const ch = await phone.challenge();
    const qr = await h.qr();
    const body = { qr };
    const headers = phone.sign('POST', '/scan/start', Buffer.from(JSON.stringify(body)), ch.body.challenge);
    const results = await Promise.all([phone.c.post('/api/scan/start', body, { headers }), phone.c.post('/api/scan/start', body, { headers })]);
    const ok = results.filter((x) => x.status === 200);
    assert.equal(ok.length, 1);
    assert.ok(results.some((x) => code(x) === 'device_challenge_replayed'));
    for (const x of ok) await phone.c.post(`/api/scan/${x.body.scanSessionId}/cancel`, {}, { headers: { 'x-scan-nonce': x.body.nonce } });
  });

  test("a challenge issued for one employee's device can't be used by another account", async () => {
    const other = await newEmployee();
    const otherPhone = await Phone.signedIn(other);
    await otherPhone.register();
    const ch = await phone.challenge();
    const r = await otherPhone.signedJson('/scan/start', { qr: await h.qr() }, ch.body.challenge);
    assert.equal(code(r), 'device_challenge_invalid');
  });

  test("a phone clock far off is rejected", async () => {
    const ch = await phone.challenge();
    const r = await phone.signedJson('/scan/start', { qr: await h.qr() }, ch.body.challenge, { ts: h.clock.t - 3600_000 });
    assert.equal(code(r), 'device_clock_skew');
  });

  test('the selfie step must be signed too', async () => {
    h.advance(3600_000);
    const s = await phone.startScan();
    assert.equal(s.status, 200, JSON.stringify(s.body));
    const r = await phone.c.req('POST', `/api/scan/${s.body.scanSessionId}/selfie`, undefined, { raw: fakeJpeg(), headers: { 'x-scan-nonce': s.body.nonce } });
    assert.equal(code(r), 'device_signature_required');
    // A selfie signed over different bytes is refused as well.
    const jpeg = fakeJpeg();
    const path = `/scan/${s.body.scanSessionId}/selfie`;
    const tampered = await phone.c.req('POST', `/api${path}`, undefined, { raw: fakeJpeg(), headers: { 'x-scan-nonce': s.body.nonce, ...phone.sign('POST', path, jpeg, s.body.deviceChallenge.challenge) } });
    assert.equal(code(tampered), 'device_signature_invalid');
  });

  test('iOS-style raw public keys and WebCrypto-style raw signatures are accepted', async () => {
    const iu = await newEmployee();
    const p = await Phone.signedIn(iu);
    // iOS exports the public key as the bare X9.63 point (last 65 bytes of the SPKI).
    const raw = Buffer.from(p.publicKey, 'base64').subarray(-65).toString('base64');
    const ch = await p.challenge('register');
    const body = { ...p.meta(), publicKey: raw, platform: 'ios' };
    const msg = canonicalRequest({ method: 'POST', path: '/api/devices/register-first', userId: iu.id, deviceId: p.deviceId, challenge: ch.body.challenge, timestamp: h.clock.t, bodyHash: createHash('sha256').update(JSON.stringify(body)).digest('hex') });
    const p1363 = cryptoSign('sha256', Buffer.from(msg), { key: p.priv, dsaEncoding: 'ieee-p1363' });
    assert.equal(p1363.length, 64);
    const r = await p.c.post('/api/devices/register-first', body, {
      headers: { 'x-device-id': p.deviceId, 'x-device-challenge': ch.body.challenge, 'x-device-timestamp': String(h.clock.t), 'x-device-signature': p1363.toString('base64') },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  });
});

describe('rollout', () => {
  test('optional mode lets unsigned scans through, flagged', async () => {
    await h.settings({ device_binding: 'optional' });
    try {
      const u = await newEmployee();
      const c = await loggedIn(h, u);
      const r = await c.post('/api/scan/start', { qr: await h.qr() });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const s = await one(h.ctx.db, 'SELECT risk_flags FROM scan_sessions WHERE id = ?', r.body.scanSessionId);
      assert.ok(JSON.parse(s!.risk_flags).includes('unsigned_device'));
    } finally {
      await h.settings({ device_binding: 'required' });
    }
  });

  test('Admins scanning for themselves are not subject to employee device binding', async () => {
    const admin = await loggedIn(h, h.users.superAdmin);
    const r = await admin.post('/api/scan/start', { qr: await h.qr() });
    assert.notEqual(r.body?.error?.code, 'device_signature_required');
  });

  test('lateness is unchanged when scans are signed', async () => {
    const u = await newEmployee();
    const p = await Phone.signedIn(u);
    await p.register();
    h.setTime('2026-11-04', '09:30');
    const r = await p.clock();
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.eventType, 'clock_in');
    assert.ok(r.body.lateMinutes > 0);
  });
});
