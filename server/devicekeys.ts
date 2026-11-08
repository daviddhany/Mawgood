import { createHash, createPublicKey, randomBytes, verify as cryptoVerify, type KeyObject } from 'node:crypto';
import { Router, type Request } from 'express';
import { canManage } from './accounts.ts';
import { loadTargetUser } from './admin.ts';
import { audit, raiseAlert, type Actor } from './audit.ts';
import type { Ctx } from './context.ts';
import { HttpError } from './context.ts';
import { newId, sha256 } from './crypto.ts';
import { all, isUniqueViolation, one, run, tx, type Row } from './db.ts';
import { ADMIN_ROLES, clientIp, getAuth, idParam, noStore, oneOf, reason, requireAuth, str, type Auth } from './http.ts';
import { getSettings, type Settings } from './settings.ts';

/**
 * Cryptographic device binding: ONE EMPLOYEE = ONE APPROVED DEVICE.
 *
 * Each phone (or browser) holds a non-exportable ECDSA P-256 private key in its keystore and
 * registers only the public key here. Every attendance request is signed over a one-time server
 * challenge plus the exact method, path, employee, device, timestamp and body hash, so a password
 * alone (or a copied session token) can't clock anybody in from another phone.
 *
 * - The first device an employee ever registers is approved automatically (no Admin task).
 * - Any later device needs an Admin to approve a replacement request.
 * - The database enforces at most one approved device per employee (partial unique index), and
 *   every state change runs in a transaction that locks the employee's row, so concurrent
 *   registrations or approvals can't produce two approved devices.
 */

export const CHALLENGE_TTL_MS = 60_000;
const MAX_CLOCK_SKEW_MS = 5 * 60_000;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{43}$/;
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const SIG_VERSION = 'HADIR-DEVICE-SIG-V1';
// DER prefix of a P-256 SubjectPublicKeyInfo; iOS exports the bare 65-byte X9.63 point.
const P256_SPKI_PREFIX = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex');

type Purpose = 'request' | 'register' | 'replace';

// ---------- Crypto helpers ----------

export function parsePublicKey(input: unknown): { spki: Buffer; key: KeyObject; deviceId: string } {
  if (typeof input !== 'string' || input.length < 80 || input.length > 400) {
    throw new HttpError(400, 'device_key_invalid', 'The device key is not valid.');
  }
  const raw = Buffer.from(input, 'base64');
  const der = raw.length === 65 && raw[0] === 0x04 ? Buffer.concat([P256_SPKI_PREFIX, raw]) : raw;
  let key: KeyObject;
  try {
    key = createPublicKey({ key: der, format: 'der', type: 'spki' });
  } catch {
    throw new HttpError(400, 'device_key_invalid', 'The device key is not valid.');
  }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new HttpError(400, 'device_key_invalid', 'Only ECDSA P-256 device keys are accepted.');
  }
  const spki = key.export({ format: 'der', type: 'spki' }) as Buffer;
  return { spki, key, deviceId: createHash('sha256').update(spki).digest('base64url') };
}

/** The exact bytes a device signs. Line-separated, fixed order; no field may contain a newline. */
export function canonicalRequest(p: { method: string; path: string; userId: string; deviceId: string; challenge: string; timestamp: number; bodyHash: string }): string {
  return [SIG_VERSION, p.method.toUpperCase(), p.path, p.userId, p.deviceId, p.challenge, String(p.timestamp), p.bodyHash].join('\n');
}

function verifySignature(key: KeyObject, message: string, signature: Buffer): boolean {
  try {
    // Android Keystore and iOS return DER; WebCrypto returns raw r||s (64 bytes).
    const dsaEncoding = signature.length === 64 ? 'ieee-p1363' : 'der';
    return cryptoVerify('sha256', Buffer.from(message, 'utf8'), { key, dsaEncoding }, signature);
  } catch {
    return false;
  }
}

function bodyHash(req: Request): string {
  const raw = Buffer.isBuffer(req.body) ? req.body : ((req as Request & { rawBody?: Buffer }).rawBody ?? Buffer.alloc(0));
  return createHash('sha256').update(raw).digest('hex');
}

/** Ties log lines for one request together (Vercel's request id when present). */
export function correlationId(req: Request): string {
  const r = req as Request & { _cid?: string };
  if (!r._cid) {
    const sent = req.headers['x-vercel-id'] ?? req.headers['x-request-id'];
    r._cid = typeof sent === 'string' && /^[\w:.-]{1,120}$/.test(sent) ? sent : randomBytes(8).toString('hex');
  }
  return r._cid;
}

type SigHeaders = { deviceId: string; challenge: string; timestamp: number; signature: Buffer };

function readSigHeaders(req: Request): SigHeaders | null {
  const h = (n: string) => (typeof req.headers[n] === 'string' ? (req.headers[n] as string) : undefined);
  const deviceId = h('x-device-id');
  const challenge = h('x-device-challenge');
  const ts = h('x-device-timestamp');
  const sig = h('x-device-signature');
  if (!challenge && !sig) return null;
  if (!deviceId || !DEVICE_ID_RE.test(deviceId) || !challenge || !CHALLENGE_RE.test(challenge) || !ts || !/^\d{10,16}$/.test(ts) || !sig || sig.length > 200) {
    throw new HttpError(400, 'device_signature_invalid', 'The device signature is malformed.');
  }
  return { deviceId, challenge, timestamp: Number(ts), signature: Buffer.from(sig, 'base64') };
}

function sentDeviceId(req: Request): string | null {
  const v = req.headers['x-device-id'];
  return typeof v === 'string' && DEVICE_ID_RE.test(v) ? v : null;
}

// ---------- Challenges ----------

export async function issueChallenge(ctx: Ctx, userId: string, purpose: Purpose, deviceKeyId: string | null) {
  const challenge = randomBytes(32).toString('base64url');
  const now = ctx.now();
  await run(
    ctx.db,
    'INSERT INTO device_challenges (id, user_id, device_key_id, purpose, nonce_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    newId(),
    userId,
    deviceKeyId,
    purpose,
    sha256(challenge),
    now,
    now + CHALLENGE_TTL_MS,
  );
  return { challenge, expiresAt: now + CHALLENGE_TTL_MS };
}

async function deviceFailure(ctx: Ctx, req: Request, actor: Actor, action: string, code: string, message: string, details: Record<string, unknown>): Promise<never> {
  await audit(ctx, actor, action, { type: 'device', id: (details.deviceKeyId as string) ?? null }, { ...details, failure: code, correlationId: correlationId(req) });
  throw new HttpError(403, code, message);
}

/**
 * Validates and atomically consumes a challenge after checking the signature over the request.
 * Order: challenge exists and belongs to this employee/purpose/device, unused, unexpired, timestamp
 * fresh, signature valid, then consumed with a conditional UPDATE so two concurrent uses can't
 * both succeed.
 */
async function verifySignedRequest(ctx: Ctx, req: Request, auth: Auth, purpose: Purpose, sig: SigHeaders, key: KeyObject, deviceKeyId: string | null): Promise<void> {
  const details = { deviceId: sig.deviceId, deviceKeyId, purpose, path: req.path };
  const ch = await one(ctx.db, 'SELECT * FROM device_challenges WHERE nonce_hash = ?', sha256(sig.challenge));
  if (!ch || ch.user_id !== auth.user.id || ch.purpose !== purpose || (ch.device_key_id ?? null) !== deviceKeyId) {
    return deviceFailure(ctx, req, auth.actor, 'device.authentication_failed', 'device_challenge_invalid', 'This security check is not valid. Please try again.', details);
  }
  if (ch.used_at) {
    return deviceFailure(ctx, req, auth.actor, 'device.replay_attack_detected', 'device_challenge_replayed', 'This security check was already used. Please try again.', details);
  }
  if (ch.expires_at <= ctx.now()) {
    return deviceFailure(ctx, req, auth.actor, 'device.authentication_failed', 'device_challenge_expired', 'This security check expired. Please try again.', details);
  }
  if (Math.abs(sig.timestamp - ctx.now()) > MAX_CLOCK_SKEW_MS) {
    return deviceFailure(ctx, req, auth.actor, 'device.authentication_failed', 'device_clock_skew', "Your phone's clock is wrong. Set it to automatic time and try again.", details);
  }
  const message = canonicalRequest({
    method: req.method,
    path: req.originalUrl.split('?')[0],
    userId: auth.user.id, // identity always comes from the session, never from the client
    deviceId: sig.deviceId,
    challenge: sig.challenge,
    timestamp: sig.timestamp,
    bodyHash: bodyHash(req),
  });
  if (!verifySignature(key, message, sig.signature)) {
    return deviceFailure(ctx, req, auth.actor, 'device.invalid_signature', 'device_signature_invalid', 'The security signature from this phone is not valid.', details);
  }
  const used = await run(ctx.db, 'UPDATE device_challenges SET used_at = ? WHERE id = ? AND used_at IS NULL', ctx.now(), ch.id);
  if (Number(used.changes) !== 1) {
    return deviceFailure(ctx, req, auth.actor, 'device.replay_attack_detected', 'device_challenge_replayed', 'This security check was already used. Please try again.', details);
  }
}

// ---------- Attendance protection ----------

/**
 * Required on every attendance-creating request (scan start, selfie, photo exception) for
 * employees. Returns the approved device, or null when binding is off (or optional and unsigned).
 */
export async function requireDeviceSignature(ctx: Ctx, req: Request, auth: Auth, settings: Settings): Promise<{ device: Row | null; flags: string[] }> {
  if (settings.device_binding === 'off' || auth.user.role !== 'employee') return { device: null, flags: [] };
  const sig = readSigHeaders(req);
  if (!sig) {
    if (settings.device_binding === 'optional') return { device: null, flags: ['unsigned_device'] };
    return deviceFailure(ctx, req, auth.actor, 'device.authentication_failed', 'device_signature_required', 'Open Mawgood on your registered phone to clock in.', { path: req.path, reason: 'missing_signature' });
  }
  const device = await one(ctx.db, 'SELECT * FROM employee_devices WHERE device_id = ? AND user_id = ?', sig.deviceId, auth.user.id);
  if (!device || device.status !== 'approved') {
    const code = device && (device.status === 'revoked' || device.status === 'replaced') ? 'device_revoked' : 'device_not_approved';
    return deviceFailure(ctx, req, auth.actor, 'device.authentication_failed', code, code === 'device_revoked' ? 'This phone is no longer authorized for Mawgood attendance.' : 'Your Mawgood account is linked to another phone.', {
      deviceId: sig.deviceId,
      deviceKeyId: device?.id ?? null,
      status: device?.status ?? 'unknown',
    });
  }
  await verifySignedRequest(ctx, req, auth, 'request', sig, parsePublicKey(device.public_key).key, device.id);
  await run(ctx.db, 'UPDATE employee_devices SET last_authenticated_at = ? WHERE id = ?', ctx.now(), device.id);
  await run(ctx.db, 'UPDATE sessions SET device_key_id = ? WHERE id = ?', device.id, auth.session.id);
  await audit(ctx, auth.actor, 'device.authentication_success', { type: 'device', id: device.id }, { path: req.path, correlationId: correlationId(req) });
  return { device, flags: [] };
}

/** Called at login: notes when an employee signs in from a phone that isn't their approved one. */
export async function noteLoginDevice(ctx: Ctx, req: Request, user: Row, actor: Actor): Promise<void> {
  if (user.role !== 'employee') return;
  const sent = sentDeviceId(req);
  if (!sent) return;
  const approved = await one(ctx.db, "SELECT id, device_id FROM employee_devices WHERE user_id = ? AND status = 'approved'", user.id);
  if (approved && approved.device_id !== sent) {
    await audit(ctx, actor, 'device.unauthorized_login', { type: 'user', id: user.id }, { deviceId: sent, correlationId: correlationId(req) });
  }
}

// ---------- Views ----------

function deviceView(d: Row) {
  return {
    id: d.id,
    deviceId: d.device_id,
    platform: d.platform,
    deviceModel: d.device_model,
    osVersion: d.os_version,
    appVersion: d.app_version,
    hardwareBacked: !!d.hardware_backed,
    attestationStatus: d.attestation_status,
    status: d.status,
    registrationType: d.registration_type,
    registeredAt: d.registered_at,
    approvedAt: d.approved_at,
    approvedBy: d.approver_name ?? d.approved_by ?? null,
    revokedAt: d.revoked_at,
    revokeReason: d.revoke_reason,
    replacementReason: d.replacement_reason,
    lastAuthenticatedAt: d.last_authenticated_at,
  };
}

function readMetadata(body: any) {
  const platform = oneOf(body?.platform, 'platform', ['android', 'ios', 'web'] as const);
  const opt = (v: unknown, field: string, max: number) => (v === undefined || v === null || v === '' ? null : str(v, field, { max }).replace(/[\r\n]/g, ' '));
  return {
    platform,
    deviceModel: opt(body?.deviceModel, 'deviceModel', 100),
    osVersion: opt(body?.osVersion, 'osVersion', 40),
    appVersion: opt(body?.appVersion, 'appVersion', 40),
    hardwareBacked: body?.hardwareBacked === true ? 1 : 0,
  };
}

/** Locks the employee's row for the rest of the transaction: one device operation at a time. */
async function lockUser(ctx: Ctx, userId: string): Promise<Row> {
  return (await one(ctx.db, 'SELECT * FROM users WHERE id = ? FOR UPDATE', userId))!;
}

function accountBlocked(ctx: Ctx, user: Row): boolean {
  return user.status !== 'active' || (user.locked_until && user.locked_until > ctx.now());
}

// ---------- Employee routes ----------

export function deviceRoutes(ctx: Ctx): Router {
  const r = Router();
  r.use('/devices', noStore, requireAuth(['employee']));

  /** Where this phone stands: unregistered, approved, other_device, pending, rejected, revoked, no_active_device. */
  r.get('/devices/me', async (req, res) => {
    const auth = getAuth(req);
    const settings = await getSettings(ctx);
    const deviceId = sentDeviceId(req);
    const rows = await all(ctx.db, 'SELECT * FROM employee_devices WHERE user_id = ? ORDER BY registered_at DESC', auth.user.id);
    const approved = rows.find((d) => d.status === 'approved');
    const mine = deviceId ? rows.find((d) => d.device_id === deviceId) : undefined;
    const pending = await one(ctx.db, "SELECT * FROM device_replacement_requests WHERE user_id = ? AND status = 'pending'", auth.user.id);
    const everRegistered = rows.some((d) => ['approved', 'revoked', 'replaced'].includes(d.status));
    let state: string;
    let rejectionReason: string | null = null;
    if (!everRegistered) state = 'unregistered';
    else if (mine?.status === 'approved') state = 'approved';
    else if (mine && pending?.new_device_key_id === mine.id) state = 'pending';
    else if (mine?.status === 'rejected') {
      state = 'rejected';
      rejectionReason = (await one(ctx.db, "SELECT decision_reason FROM device_replacement_requests WHERE new_device_key_id = ? AND status = 'rejected' ORDER BY decided_at DESC LIMIT 1", mine.id))?.decision_reason ?? null;
    } else if (mine && (mine.status === 'revoked' || mine.status === 'replaced')) state = 'revoked';
    else if (approved) state = 'other_device';
    else state = 'no_active_device';
    res.json({
      binding: settings.device_binding,
      state,
      device: mine ? deviceView(mine) : null,
      pendingRequest: pending ? { createdAt: pending.created_at, forThisDevice: !!mine && pending.new_device_key_id === mine.id } : null,
      rejectionReason,
    });
  });

  r.post('/devices/challenge', async (req, res) => {
    const auth = getAuth(req);
    await ctx.limiter.enforce(`device-challenge:${auth.user.id}`, 60, 60_000);
    const purpose = oneOf(req.body?.purpose ?? 'request', 'purpose', ['request', 'register', 'replace'] as const);
    if (purpose !== 'request') {
      res.json(await issueChallenge(ctx, auth.user.id, purpose, null));
      return;
    }
    const deviceId = sentDeviceId(req);
    const device = deviceId ? await one(ctx.db, "SELECT id FROM employee_devices WHERE user_id = ? AND device_id = ? AND status = 'approved'", auth.user.id, deviceId) : undefined;
    if (!device) {
      await audit(ctx, auth.actor, 'device.authentication_failed', { type: 'device', id: null }, { deviceId, failure: 'device_not_approved', stage: 'challenge', correlationId: correlationId(req) });
      throw new HttpError(403, 'device_not_approved', 'Your Mawgood account is linked to another phone.');
    }
    res.json(await issueChallenge(ctx, auth.user.id, 'request', device.id));
  });

  /** Scenario A: the employee's very first device is approved automatically, atomically. */
  r.post('/devices/register-first', async (req, res) => {
    const auth = getAuth(req);
    await ctx.limiter.enforce(`device-register:${auth.user.id}`, 10, 3600_000);
    const settings = await getSettings(ctx);
    if (settings.device_binding === 'off') throw new HttpError(409, 'device_binding_off', 'Device registration is turned off.');
    const sig = readSigHeaders(req);
    if (!sig) throw new HttpError(400, 'device_signature_required', 'The registration must be signed by this phone.');
    const pk = parsePublicKey(req.body?.publicKey);
    if (pk.deviceId !== sig.deviceId) throw new HttpError(400, 'device_key_invalid', 'The device key does not match its identifier.');
    const meta = readMetadata(req.body);
    // Proof of possession: the phone signs with the private half of the key it registers.
    await verifySignedRequest(ctx, req, auth, 'register', sig, pk.key, null);

    let outcome: { device?: Row; blocked?: string; already?: boolean };
    try {
      outcome = await tx(ctx.db, async () => {
        const user = await lockUser(ctx, auth.user.id);
        if (accountBlocked(ctx, user)) return { blocked: 'account_locked' };
        const rows = await all(ctx.db, 'SELECT * FROM employee_devices WHERE user_id = ?', user.id);
        const same = rows.find((d) => d.device_id === pk.deviceId);
        if (same?.status === 'approved') return { device: same, already: true }; // Scenario B: same phone again
        if (rows.some((d) => d.status === 'approved')) return { blocked: 'device_already_registered' };
        if (rows.some((d) => ['revoked', 'replaced'].includes(d.status))) return { blocked: 'device_replacement_required' };
        if (await one(ctx.db, "SELECT 1 FROM device_replacement_requests WHERE user_id = ? AND status = 'pending'", user.id)) return { blocked: 'device_replacement_pending' };
        if (await one(ctx.db, 'SELECT 1 FROM employee_devices WHERE device_id = ?', pk.deviceId)) return { blocked: 'device_key_in_use' };
        const id = newId();
        const now = ctx.now();
        await run(
          ctx.db,
          `INSERT INTO employee_devices (id, user_id, device_id, public_key, key_algorithm, platform, device_model, os_version, app_version, hardware_backed,
             status, registration_type, registered_at, approved_at, last_authenticated_at)
           VALUES (?, ?, ?, ?, 'ES256', ?, ?, ?, ?, ?, 'approved', 'first_device_automatic', ?, ?, ?)`,
          id,
          user.id,
          pk.deviceId,
          pk.spki.toString('base64'),
          meta.platform,
          meta.deviceModel,
          meta.osVersion,
          meta.appVersion,
          meta.hardwareBacked,
          now,
          now,
          now,
        );
        await run(ctx.db, 'UPDATE users SET active_device_key_id = ? WHERE id = ?', id, user.id);
        await run(ctx.db, 'UPDATE sessions SET device_key_id = ? WHERE id = ?', id, auth.session.id);
        return { device: (await one(ctx.db, 'SELECT * FROM employee_devices WHERE id = ?', id))! };
      });
    } catch (e) {
      // Two phones racing: the partial unique index lets exactly one become approved.
      if (!isUniqueViolation(e)) throw e;
      outcome = { blocked: 'device_already_registered' };
    }
    if (outcome.blocked) {
      await audit(ctx, auth.actor, 'device.registration_blocked', { type: 'user', id: auth.user.id }, { deviceId: pk.deviceId, failure: outcome.blocked, correlationId: correlationId(req) });
      const messages: Record<string, string> = {
        account_locked: 'Your account is locked or inactive.',
        device_already_registered: 'Your Mawgood account is already linked to another phone.',
        device_replacement_required: 'Your previous phone was removed. Request a device replacement from your administrator.',
        device_replacement_pending: 'Your device replacement request is waiting for administrator approval.',
        device_key_in_use: 'This phone is already registered to another account.',
      };
      throw new HttpError(409, outcome.blocked, messages[outcome.blocked]);
    }
    if (!outcome.already) {
      await audit(ctx, auth.actor, 'device.first_registration_auto_approved', { type: 'device', id: outcome.device!.id }, {
        deviceId: pk.deviceId,
        platform: meta.platform,
        hardwareBacked: !!meta.hardwareBacked,
        approvalSource: 'SYSTEM_FIRST_REGISTRATION',
        correlationId: correlationId(req),
      });
    }
    res.json({ state: 'approved', device: deviceView(outcome.device!) });
  });

  /** Scenario D: a new phone asks to replace the approved one. Never approved without an Admin. */
  r.post('/devices/replacement-request', async (req, res) => {
    const auth = getAuth(req);
    await ctx.limiter.enforce(`device-replace:${auth.user.id}`, 5, 3600_000);
    const sig = readSigHeaders(req);
    if (!sig) throw new HttpError(400, 'device_signature_required', 'The request must be signed by this phone.');
    const pk = parsePublicKey(req.body?.publicKey);
    if (pk.deviceId !== sig.deviceId) throw new HttpError(400, 'device_key_invalid', 'The device key does not match its identifier.');
    const meta = readMetadata(req.body);
    const why = str(req.body?.reason, 'reason', { min: 5, max: 500 });
    await verifySignedRequest(ctx, req, auth, 'replace', sig, pk.key, null);

    const outcome = await tx(ctx.db, async () => {
      const user = await lockUser(ctx, auth.user.id);
      if (accountBlocked(ctx, user)) return { blocked: 'account_locked' };
      const rows = await all(ctx.db, 'SELECT * FROM employee_devices WHERE user_id = ?', user.id);
      if (!rows.some((d) => ['approved', 'revoked', 'replaced'].includes(d.status))) return { blocked: 'device_first_registration_available' };
      const same = rows.find((d) => d.device_id === pk.deviceId);
      if (same?.status === 'approved') return { blocked: 'device_already_approved' };
      if (same && (same.status === 'revoked' || same.status === 'replaced')) return { blocked: 'device_revoked' };
      const pending = await one(ctx.db, "SELECT * FROM device_replacement_requests WHERE user_id = ? AND status = 'pending'", user.id);
      if (pending) return pending.new_device_key_id === same?.id ? { request: pending, already: true } : { blocked: 'device_replacement_pending' };
      if (!same && (await one(ctx.db, 'SELECT 1 FROM employee_devices WHERE device_id = ?', pk.deviceId))) return { blocked: 'device_key_in_use' };
      const now = ctx.now();
      let keyId = same?.id;
      if (same) {
        // A previously rejected phone may ask again.
        await run(
          ctx.db,
          "UPDATE employee_devices SET status = 'pending', platform = ?, device_model = ?, os_version = ?, app_version = ?, hardware_backed = ?, replacement_reason = ? WHERE id = ?",
          meta.platform,
          meta.deviceModel,
          meta.osVersion,
          meta.appVersion,
          meta.hardwareBacked,
          why,
          same.id,
        );
      } else {
        keyId = newId();
        await run(
          ctx.db,
          `INSERT INTO employee_devices (id, user_id, device_id, public_key, key_algorithm, platform, device_model, os_version, app_version, hardware_backed,
             status, registered_at, replacement_reason)
           VALUES (?, ?, ?, ?, 'ES256', ?, ?, ?, ?, ?, 'pending', ?, ?)`,
          keyId,
          user.id,
          pk.deviceId,
          pk.spki.toString('base64'),
          meta.platform,
          meta.deviceModel,
          meta.osVersion,
          meta.appVersion,
          meta.hardwareBacked,
          now,
          why,
        );
      }
      const approved = rows.find((d) => d.status === 'approved');
      const requestId = newId();
      await run(
        ctx.db,
        "INSERT INTO device_replacement_requests (id, user_id, new_device_key_id, old_device_key_id, reason, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)",
        requestId,
        user.id,
        keyId,
        approved?.id ?? null,
        why,
        now,
      );
      // This session has proven it holds the new key; approval keeps it signed in.
      await run(ctx.db, 'UPDATE sessions SET device_key_id = ? WHERE id = ?', keyId, auth.session.id);
      return { request: (await one(ctx.db, 'SELECT * FROM device_replacement_requests WHERE id = ?', requestId))! };
    });
    if ('blocked' in outcome && outcome.blocked) {
      await audit(ctx, auth.actor, 'device.registration_blocked', { type: 'user', id: auth.user.id }, { deviceId: pk.deviceId, failure: outcome.blocked, stage: 'replacement', correlationId: correlationId(req) });
      throw new HttpError(409, outcome.blocked, 'This replacement request cannot be made.');
    }
    const request = (outcome as { request: Row; already?: boolean }).request;
    if (!(outcome as { already?: boolean }).already) {
      await raiseAlert(ctx, 'device_replacement_requested', 'medium', auth.user.id, { platform: meta.platform, deviceModel: meta.deviceModel });
      await audit(ctx, auth.actor, 'device.replacement_requested', { type: 'device_request', id: request.id }, {
        deviceId: pk.deviceId,
        reason: why,
        correlationId: correlationId(req),
        ip: clientIp(req),
      });
    }
    res.json({ state: 'pending', requestedAt: request.created_at });
  });

  return r;
}

// ---------- Admin routes ----------

const REQUEST_SELECT = `
  SELECT q.*, u.full_name, u.employee_number, u.role AS user_role, dep.name AS department_name,
         nd.platform AS new_platform, nd.device_model AS new_model, nd.os_version AS new_os, nd.hardware_backed AS new_hw,
         od.platform AS old_platform, od.device_model AS old_model, od.last_authenticated_at AS old_last_auth,
         dec.full_name AS decider_name
  FROM device_replacement_requests q
  JOIN users u ON u.id = q.user_id
  LEFT JOIN departments dep ON dep.id = u.department_id
  JOIN employee_devices nd ON nd.id = q.new_device_key_id
  LEFT JOIN employee_devices od ON od.id = q.old_device_key_id
  LEFT JOIN users dec ON dec.id = q.decided_by`;

function requestView(q: Row) {
  return {
    id: q.id,
    userId: q.user_id,
    employeeName: q.full_name,
    employeeNumber: q.employee_number,
    departmentName: q.department_name,
    reason: q.reason,
    status: q.status,
    createdAt: q.created_at,
    decidedAt: q.decided_at,
    decidedBy: q.decider_name,
    decisionReason: q.decision_reason,
    newDevice: { platform: q.new_platform, model: q.new_model, osVersion: q.new_os, hardwareBacked: !!q.new_hw },
    oldDevice: q.old_platform ? { platform: q.old_platform, model: q.old_model, lastAuthenticatedAt: q.old_last_auth } : null,
  };
}

const FAILURE_ACTIONS = ['device.authentication_failed', 'device.invalid_signature', 'device.replay_attack_detected', 'device.registration_blocked', 'device.unauthorized_login'];

export function deviceAdminRoutes(ctx: Ctx): Router {
  const r = Router();
  r.use(['/admin/device-requests', '/admin/device-keys'], noStore, requireAuth(ADMIN_ROLES));

  const manageable = (auth: Auth) => (auth.user.role === 'super_admin' ? "u.role = 'employee'" : "u.role = 'employee' AND u.id != ?");
  const manageArgs = (auth: Auth) => (auth.user.role === 'super_admin' ? [] : [auth.user.id]);

  r.get('/admin/device-requests', async (req, res) => {
    const auth = getAuth(req);
    const status = oneOf(req.query.status ?? 'pending', 'status', ['pending', 'approved', 'rejected', 'all'] as const);
    const rows = await all(
      ctx.db,
      `${REQUEST_SELECT} WHERE ${manageable(auth)} ${status === 'all' ? '' : 'AND q.status = ?'} ORDER BY q.created_at DESC LIMIT 200`,
      ...manageArgs(auth),
      ...(status === 'all' ? [] : [status]),
    );
    res.json({ requests: rows.map(requestView) });
  });

  r.get('/admin/device-keys', async (req, res) => {
    const auth = getAuth(req);
    const status = oneOf(req.query.status ?? 'active', 'status', ['active', 'all'] as const);
    const rows = await all(
      ctx.db,
      `SELECT d.*, u.full_name, u.employee_number, dep.name AS department_name, ap.full_name AS approver_name
       FROM employee_devices d JOIN users u ON u.id = d.user_id LEFT JOIN departments dep ON dep.id = u.department_id
       LEFT JOIN users ap ON ap.id = d.approved_by
       WHERE ${manageable(auth)} ${status === 'active' ? "AND d.status IN ('approved', 'pending')" : ''}
       ORDER BY u.full_name, d.registered_at DESC LIMIT 1000`,
      ...manageArgs(auth),
    );
    res.json({ devices: rows.map((d) => ({ ...deviceView(d), userId: d.user_id, employeeName: d.full_name, employeeNumber: d.employee_number, departmentName: d.department_name })) });
  });

  /** Device security history for one employee: devices, replacement requests and failed attempts. */
  r.get('/admin/device-keys/user/:id', async (req, res) => {
    const auth = getAuth(req);
    const u = await loadTargetUser(ctx, auth, String(req.params.id));
    const devices = await all(ctx.db, 'SELECT d.*, ap.full_name AS approver_name FROM employee_devices d LEFT JOIN users ap ON ap.id = d.approved_by WHERE d.user_id = ? ORDER BY d.registered_at DESC', u.id);
    const requests = await all(ctx.db, `${REQUEST_SELECT} WHERE q.user_id = ? ORDER BY q.created_at DESC LIMIT 50`, u.id);
    const failures = await all(
      ctx.db,
      `SELECT at, action, details FROM audit_log WHERE actor_id = ? AND action IN (${FAILURE_ACTIONS.map(() => '?').join(', ')}) ORDER BY at DESC LIMIT 30`,
      u.id,
      ...FAILURE_ACTIONS,
    );
    res.json({
      canManage: canManage(auth.user, u),
      devices: devices.map(deviceView),
      requests: requests.map(requestView),
      failures: failures.map((f) => ({ at: f.at, action: f.action, failure: (JSON.parse(f.details) as { failure?: string }).failure ?? null })),
    });
  });

  async function loadRequestForAdmin(auth: Auth, id: string): Promise<{ q: Row; owner: Row }> {
    const q = await one(ctx.db, 'SELECT * FROM device_replacement_requests WHERE id = ?', idParam(id));
    if (!q) throw new HttpError(404, 'not_found', 'Not found.');
    const owner = await loadTargetUser(ctx, auth, q.user_id);
    if (!canManage(auth.user, owner)) throw new HttpError(403, 'cannot_manage_user', 'You can only manage employee accounts, and not your own.');
    return { q, owner };
  }

  r.post('/admin/device-requests/:id/approve', async (req, res) => {
    const auth = getAuth(req);
    const { q, owner } = await loadRequestForAdmin(auth, String(req.params.id));
    const note = req.body?.reason ? str(req.body.reason, 'reason', { max: 500 }) : null;
    const result = await tx(ctx.db, async () => {
      await lockUser(ctx, owner.id);
      const claimed = await run(ctx.db, "UPDATE device_replacement_requests SET status = 'approved', decided_by = ?, decided_at = ?, decision_reason = ? WHERE id = ? AND status = 'pending'", auth.user.id, ctx.now(), note, q.id);
      if (Number(claimed.changes) !== 1) return null;
      const now = ctx.now();
      const old = await one(ctx.db, "SELECT * FROM employee_devices WHERE user_id = ? AND status = 'approved'", owner.id);
      if (old) {
        await run(ctx.db, "UPDATE employee_devices SET status = 'replaced', revoked_at = ?, revoked_by = ?, replaced_by_device_id = ?, revoke_reason = 'replaced' WHERE id = ?", now, auth.user.id, q.new_device_key_id, old.id);
      }
      await run(
        ctx.db,
        "UPDATE employee_devices SET status = 'approved', registration_type = 'admin_approved_replacement', approved_at = ?, approved_by = ? WHERE id = ? AND status = 'pending'",
        now,
        auth.user.id,
        q.new_device_key_id,
      );
      await run(ctx.db, 'UPDATE users SET active_device_key_id = ? WHERE id = ?', q.new_device_key_id, owner.id);
      // Sign out everything except sessions that proved they hold the new key.
      const ended = await run(
        ctx.db,
        "UPDATE sessions SET revoked_at = ?, revoked_reason = 'device_replaced' WHERE user_id = ? AND revoked_at IS NULL AND (device_key_id IS NULL OR device_key_id != ?)",
        now,
        owner.id,
        q.new_device_key_id,
      );
      // Unused challenges of the old phone die with it.
      if (old) await run(ctx.db, 'UPDATE device_challenges SET used_at = ? WHERE device_key_id = ? AND used_at IS NULL', now, old.id);
      return { oldId: old?.id ?? null, sessionsEnded: Number(ended.changes) };
    });
    if (!result) throw new HttpError(409, 'request_already_decided', 'This request was already decided.');
    await audit(ctx, auth.actor, 'device.replacement_approved', { type: 'device_request', id: q.id }, {
      employeeId: owner.id,
      newDeviceKeyId: q.new_device_key_id,
      oldDeviceKeyId: result.oldId,
      sessionsEnded: result.sessionsEnded,
      approvedBy: auth.user.id,
      note,
      correlationId: correlationId(req),
    });
    res.json({ ok: true });
  });

  r.post('/admin/device-requests/:id/reject', async (req, res) => {
    const auth = getAuth(req);
    const { q, owner } = await loadRequestForAdmin(auth, String(req.params.id));
    const why = reason(req.body?.reason);
    const ok = await tx(ctx.db, async () => {
      await lockUser(ctx, owner.id);
      const claimed = await run(ctx.db, "UPDATE device_replacement_requests SET status = 'rejected', decided_by = ?, decided_at = ?, decision_reason = ? WHERE id = ? AND status = 'pending'", auth.user.id, ctx.now(), why, q.id);
      if (Number(claimed.changes) !== 1) return false;
      await run(ctx.db, "UPDATE employee_devices SET status = 'rejected' WHERE id = ? AND status = 'pending'", q.new_device_key_id);
      return true;
    });
    if (!ok) throw new HttpError(409, 'request_already_decided', 'This request was already decided.');
    await audit(ctx, auth.actor, 'device.replacement_rejected', { type: 'device_request', id: q.id }, { employeeId: owner.id, reason: why, rejectedBy: auth.user.id, correlationId: correlationId(req) });
    res.json({ ok: true });
  });

  /** Emergency revocation (lost or stolen phone): signs the phone out at once. */
  r.post('/admin/device-keys/:id/revoke', async (req, res) => {
    const auth = getAuth(req);
    const d = await one(ctx.db, 'SELECT * FROM employee_devices WHERE id = ?', idParam(req.params.id));
    if (!d) throw new HttpError(404, 'not_found', 'Not found.');
    const owner = await loadTargetUser(ctx, auth, d.user_id);
    if (!canManage(auth.user, owner)) throw new HttpError(403, 'cannot_manage_user', 'You can only manage employee accounts, and not your own.');
    const why = reason(req.body?.reason);
    const ok = await tx(ctx.db, async () => {
      await lockUser(ctx, owner.id);
      const now = ctx.now();
      const changed = await run(ctx.db, "UPDATE employee_devices SET status = 'revoked', revoked_at = ?, revoked_by = ?, revoke_reason = ? WHERE id = ? AND status IN ('approved', 'pending')", now, auth.user.id, why, d.id);
      if (Number(changed.changes) !== 1) return false;
      // A pending phone being removed also closes its request.
      await run(ctx.db, "UPDATE device_replacement_requests SET status = 'rejected', decided_by = ?, decided_at = ?, decision_reason = ? WHERE new_device_key_id = ? AND status = 'pending'", auth.user.id, now, why, d.id);
      await run(ctx.db, 'UPDATE users SET active_device_key_id = NULL WHERE id = ? AND active_device_key_id = ?', owner.id, d.id);
      await run(ctx.db, "UPDATE sessions SET revoked_at = ?, revoked_reason = 'device_revoked' WHERE user_id = ? AND revoked_at IS NULL AND (device_key_id IS NULL OR device_key_id = ?)", now, owner.id, d.id);
      await run(ctx.db, 'UPDATE device_challenges SET used_at = ? WHERE device_key_id = ? AND used_at IS NULL', now, d.id);
      return true;
    });
    if (!ok) throw new HttpError(409, 'device_not_active', 'This device is already removed.');
    await audit(ctx, auth.actor, 'device.revoked', { type: 'device', id: d.id }, { employeeId: owner.id, reason: why, revokedBy: auth.user.id, correlationId: correlationId(req) });
    res.json({ ok: true });
  });

  return r;
}
