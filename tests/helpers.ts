import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.ts';
import { loadConfig } from '../server/config.ts';
import { createCtx, type Ctx } from '../server/context.ts';
import { hashPassword, newId, randomToken, sha256 } from '../server/crypto.ts';
import { closeDb, one, openDb, run, type Row } from '../server/db.ts';
import { issueToken } from '../server/qr.ts';
import { saveSettings, type Settings } from '../server/settings.ts';
import { zonedToMs } from '../server/time.ts';

export const TZ = 'Africa/Cairo';
export const PASSWORD = 'correct-horse-battery-9';

export type Harness = {
  ctx: Ctx;
  base: string;
  clock: { t: number };
  /** Moves the clock; sessions are kept alive (as if the person keeps using the app). */
  advance: (ms: number) => void;
  /** Moves the clock without keeping sessions alive (to test idle timeouts). */
  rawAdvance: (ms: number) => void;
  setTime: (date: string, time: string) => void;
  close: () => Promise<void>;
  branch: Row;
  display: Row;
  schedule: Row;
  nightSchedule: Row;
  users: Record<'emp' | 'emp2' | 'admin' | 'reviewer' | 'superAdmin' | 'night', Row>;
  qr: () => Promise<string>;
  settings: (patch: Partial<Settings>) => Promise<void>;
};

// Clients refresh session activity before each request after a clock jump (see Client.req).
let pendingTouch: (() => Promise<void>) | null = null;

export async function setup(): Promise<Harness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hadir-test-'));
  const key = () => crypto.randomBytes(32).toString('base64');
  const config = loadConfig({
    NODE_ENV: 'test',
    DATA_DIR: dir,
    QR_SIGNING_KEY: key(),
    SELFIE_ENCRYPTION_KEY: key(),
    FIELD_ENCRYPTION_KEY: key(),
    SCRYPT_N: '1024',
    APP_ORIGIN: 'http://localhost',
  });
  // Each test file gets its own in-memory Postgres (PGlite).
  const db = await openDb({ dir: ':memory:' });
  const clock = { t: zonedToMs('2026-11-02', '08:55', TZ) }; // a Monday
  const ctx = createCtx(config, db, () => clock.t);
  const server = createApp(ctx).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const now = clock.t;
  const branchId = newId();
  await run(db, 'INSERT INTO branches (id, name, code, timezone, latitude, longitude, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', branchId, 'Main Office', 'MAIN', TZ, 30.0444, 31.2357, now);
  const scheduleId = newId();
  await run(db, 'INSERT INTO schedules (id, name, grace_minutes, created_at) VALUES (?, ?, 10, ?)', scheduleId, 'Day 9-5', now);
  for (let wd = 0; wd < 7; wd++) await run(db, 'INSERT INTO schedule_segments (id, schedule_id, weekday, start_time, end_time) VALUES (?, ?, ?, ?, ?)', newId(), scheduleId, wd, '09:00', '17:00');
  const nightId = newId();
  await run(db, 'INSERT INTO schedules (id, name, grace_minutes, created_at) VALUES (?, ?, 10, ?)', nightId, 'Night 22-06', now);
  for (let wd = 0; wd < 7; wd++) await run(db, 'INSERT INTO schedule_segments (id, schedule_id, weekday, start_time, end_time) VALUES (?, ?, ?, ?, ?)', newId(), nightId, wd, '22:00', '06:00');

  const hash = await hashPassword(PASSWORD, 1024);
  const mk = async (num: string, role: string, extra: Record<string, unknown> = {}) => {
    const id = newId();
    await run(
      db,
      `INSERT INTO users (id, employee_number, email, full_name, role, password_hash, branch_id, schedule_id, can_review_selfies, notice_ack_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      num,
      `${num.toLowerCase()}@example.com`,
      `User ${num}`,
      role,
      hash,
      branchId,
      (extra.schedule as string) ?? scheduleId,
      extra.reviewer ? 1 : 0,
      now - 86400_000 * 30,
      now - 86400_000 * 30,
      now,
    );
    return (await one(db, 'SELECT * FROM users WHERE id = ?', id))!;
  };
  const users = {
    emp: await mk('E001', 'employee'),
    emp2: await mk('E002', 'employee'),
    night: await mk('E003', 'employee', { schedule: nightId }),
    admin: await mk('A001', 'admin'),
    reviewer: await mk('A002', 'admin', { reviewer: true }),
    superAdmin: await mk('S001', 'super_admin'),
  };
  const displayId = newId();
  await run(db, "INSERT INTO display_devices (id, branch_id, name, token_hash, status, created_by, created_at) VALUES (?, ?, 'Lobby', ?, 'active', ?, ?)", displayId, branchId, sha256(randomToken()), users.superAdmin.id, now);
  // Most tests do not exercise MFA; one test turns it back on.
  await saveSettings(ctx, { require_mfa_for_admins: false, session_idle_minutes: 720, session_absolute_hours: 720, scan_review_policy: 'manual', device_policy: 'flag', single_session: false, device_binding: 'off' }, 'test');

  // Time jumps simulate an employee who keeps using the app, so sessions stay alive across days.
  const touch = async () => {
    await run(db, 'UPDATE sessions SET last_seen_at = ?, expires_at = GREATEST(expires_at, ?) WHERE revoked_at IS NULL', clock.t, clock.t + 3600_000);
  };
  return {
    ctx,
    base,
    clock,
    advance: (ms) => {
      clock.t += ms;
      pendingTouch = touch;
    },
    setTime: (date, time) => {
      clock.t = zonedToMs(date, time, TZ);
      pendingTouch = touch;
    },
    rawAdvance: (ms) => {
      clock.t += ms;
      pendingTouch = null;
    },
    close: () =>
      new Promise((r) =>
        server.close(async () => {
          await closeDb(db);
          fs.rmSync(dir, { recursive: true, force: true });
          r();
        }),
      ),
    branch: (await one(db, 'SELECT * FROM branches WHERE id = ?', branchId))!,
    display: (await one(db, 'SELECT * FROM display_devices WHERE id = ?', displayId))!,
    schedule: (await one(db, 'SELECT * FROM schedules WHERE id = ?', scheduleId))!,
    nightSchedule: (await one(db, 'SELECT * FROM schedules WHERE id = ?', nightId))!,
    users,
    qr: async () => (await issueToken(ctx, (await one(db, 'SELECT * FROM display_devices WHERE id = ?', displayId))!)).token,
    settings: (patch) => saveSettings(ctx, patch, 'test'),
  };
}

export type Res = { status: number; body: any; headers: Headers; buf?: Buffer };

/** A browser-like client with its own cookie jar and CSRF token. */
export class Client {
  base: string;
  jar = new Map<string, string>();
  csrf = '';
  constructor(base: string) {
    this.base = base;
  }

  async req(method: string, p: string, body?: unknown, opts: { headers?: Record<string, string>; raw?: Buffer; noCsrf?: boolean } = {}): Promise<Res> {
    if (pendingTouch) {
      const touch = pendingTouch;
      pendingTouch = null;
      await touch();
    }
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (this.jar.size) headers.cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    if (method !== 'GET' && this.csrf && !opts.noCsrf) headers['x-csrf-token'] = this.csrf;
    let payload: any;
    if (opts.raw) {
      payload = opts.raw;
      headers['content-type'] ??= 'image/jpeg';
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      headers['content-type'] = 'application/json';
    }
    const res = await fetch(this.base + p, { method, headers, body: payload });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      const k = pair.slice(0, i);
      const v = pair.slice(i + 1);
      if (/Max-Age=0/.test(c)) this.jar.delete(k);
      else this.jar.set(k, v);
    }
    const type = res.headers.get('content-type') ?? '';
    if (type.includes('application/json')) return { status: res.status, body: await res.json(), headers: res.headers };
    const buf = Buffer.from(await res.arrayBuffer());
    return { status: res.status, body: buf.toString('utf8'), headers: res.headers, buf };
  }

  get(p: string) {
    return this.req('GET', p);
  }
  post(p: string, body?: unknown, opts?: Parameters<Client['req']>[3]) {
    return this.req('POST', p, body ?? {}, opts);
  }

  async login(user: Row, password = PASSWORD): Promise<Res> {
    const r = await this.post('/api/auth/login', { email: user.email, password });
    if (r.status === 200) this.csrf = r.body.csrfToken;
    return r;
  }
}

export async function loggedIn(h: Harness, user: Row): Promise<Client> {
  const c = new Client(h.base);
  const r = await c.login(user);
  if (r.status !== 200) throw new Error(`login failed: ${JSON.stringify(r.body)}`);
  return c;
}

/** Builds a structurally valid JPEG (no real pixels needed - the server never decodes images). */
export function fakeJpeg(width = 480, height = 640, withExif = false): Buffer {
  const seg = (marker: number, data: Buffer) => {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(data.length + 2);
    return Buffer.concat([Buffer.from([0xff, marker]), len, data]);
  };
  const app0 = seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'binary'));
  const exif = seg(0xe1, Buffer.concat([Buffer.from('Exif\0\0'), Buffer.from('GPS-SECRET-LOCATION')]));
  const sof = Buffer.alloc(15);
  sof[0] = 8;
  sof.writeUInt16BE(height, 1);
  sof.writeUInt16BE(width, 3);
  sof[5] = 3;
  const sof0 = seg(0xc0, sof);
  const sos = seg(0xda, Buffer.from([1, 1, 0, 0, 63, 0]));
  const data = crypto.randomBytes(4000).map((b) => (b === 0xff ? 0x00 : b));
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, ...(withExif ? [exif] : []), sof0, sos, data, Buffer.from([0xff, 0xd9])]);
}

export async function startScan(c: Client, qr: string, extra: Record<string, unknown> = {}): Promise<Res> {
  return c.post('/api/scan/start', { qr, ...extra });
}

export async function submitSelfie(c: Client, scan: { scanSessionId: string; nonce: string }, jpeg = fakeJpeg()): Promise<Res> {
  return c.req('POST', `/api/scan/${scan.scanSessionId}/selfie`, undefined, { raw: jpeg, headers: { 'x-scan-nonce': scan.nonce } });
}

/** Full happy-path scan: start + selfie. */
export async function clock(h: Harness, c: Client): Promise<Res> {
  const s = await startScan(c, await h.qr());
  if (s.status !== 200) return s;
  return submitSelfie(c, s.body);
}
