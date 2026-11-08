import express, { Router, type Request } from 'express';
import { resolveNextEvent, recordEvent, type NextEvent } from './attendance.ts';
import { audit, raiseAlert } from './audit.ts';
import type { Ctx } from './context.ts';
import { HttpError } from './context.ts';
import { newId, randomToken, safeEqual, sha256 } from './crypto.ts';
import { one, run, tx, type Row } from './db.ts';
import { issueChallenge, requireDeviceSignature } from './devicekeys.ts';
import { currentDevice } from './devices.ts';
import { ATTENDANCE_ROLES, clientIp, getAuth, noStore, oneOf, requireAuth, str, type Auth } from './http.ts';
import { consumeQr, validateQr } from './qr.ts';
import { MAX_SELFIE_BYTES, prepareSelfie, removeSelfieFile, writeSelfieFile } from './selfies.ts';
import { getSettings, type Settings } from './settings.ts';
import { haversineMeters } from './time.ts';

export const EXCEPTION_CATEGORIES = ['camera_denied', 'camera_unavailable', 'capture_failed', 'accessibility', 'other', 'standing_exemption'] as const;

async function recordScanFailure(ctx: Ctx, auth: Auth, reason: string, settings: Settings) {
  const now = ctx.now();
  await run(ctx.db, 'INSERT INTO scan_failures (id, user_id, reason, created_at) VALUES (?, ?, ?, ?)', newId(), auth.user.id, reason, now);
  const recent = await one(ctx.db, 'SELECT COUNT(*) AS n FROM scan_failures WHERE user_id = ? AND created_at > ?', auth.user.id, now - 10 * 60_000);
  if (Number(recent?.n) >= settings.failed_scan_alert_threshold) {
    await raiseAlert(ctx, 'repeated_failed_scans', 'medium', auth.user.id, { count: Number(recent!.n), windowMinutes: 10 });
    // Suspicious activity: require the employee to re-enter their password before scanning again.
    await run(ctx.db, 'UPDATE sessions SET reauth_required = 1 WHERE id = ?', auth.session.id);
  }
}

type LocationInput = { lat?: unknown; lng?: unknown; accuracy?: unknown; mocked?: unknown } | undefined;

function evaluateLocation(branch: Row, loc: LocationInput, settings: Settings) {
  if (!branch.geofence_enabled || branch.latitude === null || branch.longitude === null) {
    return { status: 'not_required', distance: null as number | null, accuracy: null as number | null, flags: [] as string[] };
  }
  const lat = Number(loc?.lat);
  const lng = Number(loc?.lng);
  const accuracy = Number(loc?.accuracy);
  if (!loc || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || !Number.isFinite(accuracy)) {
    return { status: 'unavailable', distance: null, accuracy: null, flags: ['location_unavailable'] };
  }
  // Only the distance and accuracy are stored, never the raw coordinates.
  const distance = Math.round(haversineMeters(lat, lng, branch.latitude, branch.longitude));
  const acc = Math.round(accuracy);
  // The native app passes the OS 'mocked location' indicator. It is a hint only: absent on many devices.
  const mocked = loc.mocked === true ? ['location_mocked'] : [];
  if (acc > settings.location_max_accuracy_m) return { status: 'low_accuracy', distance, accuracy: acc, flags: ['location_low_accuracy', ...mocked] };
  if (distance - Math.min(acc, branch.geofence_radius_m) > branch.geofence_radius_m) {
    return { status: 'outside', distance, accuracy: acc, flags: ['location_outside', ...mocked] };
  }
  return { status: mocked.length ? 'mocked' : 'inside', distance, accuracy: acc, flags: mocked };
}

async function implausibleTravel(ctx: Ctx, userId: string, branch: Row, settings: Settings): Promise<boolean> {
  if (branch.latitude === null) return false;
  const last = await one(
    ctx.db,
    `SELECT e.server_time, b.latitude, b.longitude, b.id AS branch_id FROM attendance_events e JOIN branches b ON b.id = e.branch_id
     WHERE e.user_id = ? ORDER BY e.server_time DESC LIMIT 1`,
    userId,
  );
  if (!last || last.branch_id === branch.id || last.latitude === null) return false;
  const km = haversineMeters(last.latitude, last.longitude, branch.latitude, branch.longitude) / 1000;
  const hours = Math.max((ctx.now() - last.server_time) / 3600_000, 1 / 60);
  return km > 1 && km / hours > settings.implausible_speed_kmh;
}

/** Loads a scan session and checks it is bound to this signed-in employee, auth session, device and nonce. */
async function bindScanSession(ctx: Ctx, req: Request, signed = true): Promise<{ auth: Auth; scan: Row }> {
  const auth = getAuth(req);
  const id = String(req.params.id ?? '');
  const scan = /^[0-9a-f-]{36}$/.test(id) ? await one(ctx.db, 'SELECT * FROM scan_sessions WHERE id = ?', id) : undefined;
  // Same response whether the session does not exist or belongs to someone else.
  if (!scan || scan.user_id !== auth.user.id) throw new HttpError(404, 'scan_session_not_found', 'This scan is no longer active. Please scan again.');
  const nonce = req.headers['x-scan-nonce'];
  const device = await currentDevice(ctx, req, auth.user.id);
  const mismatch =
    typeof nonce !== 'string' ||
    !safeEqual(sha256(nonce), scan.nonce_hash) ||
    scan.auth_session_id !== auth.session.id ||
    (scan.device_id ?? null) !== (device?.id ?? null);
  if (mismatch) {
    await audit(ctx, auth.actor, 'scan.session_mismatch', { type: 'scan_session', id: scan.id });
    throw new HttpError(403, 'scan_session_mismatch', 'This scan does not match your current session. Please scan again.');
  }
  if (scan.status === 'awaiting_selfie' && ctx.now() > scan.expires_at) {
    await run(ctx.db, "UPDATE scan_sessions SET status = 'expired' WHERE id = ? AND status = 'awaiting_selfie'", scan.id);
    throw new HttpError(410, 'scan_session_expired', 'This scan took too long and expired. Please scan the code again.');
  }
  if (scan.status !== 'awaiting_selfie') throw new HttpError(409, 'scan_already_submitted', 'This scan was already submitted.');
  if (signed) {
    // Every attendance-creating step is signed by the approved device, the same one that started the scan.
    const { device } = await requireDeviceSignature(ctx, req, auth, await getSettings(ctx));
    if (scan.device_key_id && device?.id !== scan.device_key_id) {
      await audit(ctx, auth.actor, 'scan.session_mismatch', { type: 'scan_session', id: scan.id }, { reason: 'device_key' });
      throw new HttpError(403, 'scan_session_mismatch', 'This scan does not match your current session. Please scan again.');
    }
  }
  return { auth, scan };
}

/** Atomically moves the scan session to "processing" so only one concurrent submission can win. */
async function claim(ctx: Ctx, scanId: string): Promise<void> {
  const r = await run(ctx.db, "UPDATE scan_sessions SET status = 'processing' WHERE id = ? AND status = 'awaiting_selfie' AND expires_at >= ?", scanId, ctx.now());
  if (Number(r.changes) !== 1) throw new HttpError(409, 'scan_already_submitted', 'This scan was already submitted.');
}

async function release(ctx: Ctx, scanId: string): Promise<void> {
  await run(ctx.db, "UPDATE scan_sessions SET status = 'awaiting_selfie' WHERE id = ? AND status = 'processing'", scanId);
}

async function reject(ctx: Ctx, scanId: string, reason: string): Promise<void> {
  await run(ctx.db, "UPDATE scan_sessions SET status = 'rejected', failure_reason = ?, completed_at = ? WHERE id = ?", reason, ctx.now(), scanId);
}

/** Re-checks the attendance state at submission time (another scan may have completed meanwhile). */
async function recheck(ctx: Ctx, user: Row, scan: Row, settings: Settings): Promise<NextEvent> {
  const branch = (await one(ctx.db, 'SELECT timezone FROM branches WHERE id = ?', scan.branch_id))!;
  let next: NextEvent;
  try {
    next = await resolveNextEvent(ctx, user, scan.branch_id, branch.timezone, settings);
  } catch (e) {
    await reject(ctx, scan.id, e instanceof HttpError ? e.code : 'error');
    throw e;
  }
  if (next.type !== scan.event_type) {
    await reject(ctx, scan.id, 'state_changed');
    throw new HttpError(409, 'state_changed', 'Your attendance changed during this scan. Please scan again.');
  }
  return next;
}

async function resultPayload(ctx: Ctx, scan: Row, rec: { eventId: string; shiftId: string; serverTime: number }, verification: string, flags: string[], settings: Settings) {
  const shift = await one(ctx.db, 'SELECT late_minutes, early_leave_minutes FROM shifts WHERE id = ?', rec.shiftId);
  const waits = verification === 'pending_review' || (verification === 'exception' && settings.scan_review_policy === 'manual');
  const branch = await one(ctx.db, 'SELECT name FROM branches WHERE id = ?', scan.branch_id);
  return {
    result: waits ? 'pending_review' : 'recorded',
    eventType: scan.event_type,
    serverTime: rec.serverTime,
    branchName: branch?.name,
    verificationStatus: verification,
    reviewReasons: flags,
    lateMinutes: scan.event_type === 'clock_in' ? (shift?.late_minutes ?? 0) : 0,
    earlyLeaveMinutes: scan.event_type === 'clock_out' ? (shift?.early_leave_minutes ?? 0) : 0,
  };
}

export function scanRoutes(ctx: Ctx): Router {
  const r = Router();
  r.use('/scan', noStore, requireAuth(ATTENDANCE_ROLES));

  r.post('/scan/start', async (req, res) => {
    const auth = getAuth(req);
    await ctx.limiter.enforce(`scan-user:${auth.user.id}`, 20, 60_000);
    await ctx.limiter.enforce(`scan-ip:${clientIp(req)}`, 120, 60_000);
    const settings = await getSettings(ctx);
    if (auth.session.reauth_required) throw new HttpError(401, 'reauth_required', 'For your security, please confirm your password before scanning.');
    if (!auth.user.notice_ack_at) throw new HttpError(403, 'notice_required', 'Please read the photo notice first.');
    const bound = await requireDeviceSignature(ctx, req, auth, settings);

    let qr: Row;
    try {
      qr = await validateQr(ctx, req.body?.qr);
    } catch (e) {
      if (e instanceof HttpError) await recordScanFailure(ctx, auth, e.code, settings);
      throw e;
    }
    const branch = (await one(ctx.db, 'SELECT * FROM branches WHERE id = ?', qr.branch_id))!;
    const flags: string[] = [...bound.flags];
    const device = await currentDevice(ctx, req, auth.user.id);
    // The older browser-credential check only applies where cryptographic binding doesn't.
    const legacyDeviceCheck = settings.device_binding === 'off' || auth.user.role !== 'employee';
    if (legacyDeviceCheck && settings.device_policy !== 'off' && (!device || device.status !== 'trusted')) {
      if (settings.device_policy === 'enforce' && auth.user.role === 'employee') {
        await audit(ctx, auth.actor, 'scan.device_not_approved', { type: 'device', id: device?.id ?? null });
        throw new HttpError(403, 'device_not_approved', 'This phone is not approved for your account. Ask an Admin to approve it, or scan from your own phone.');
      }
      flags.push('untrusted_device');
    }
    if (auth.user.branch_id && auth.user.branch_id !== branch.id) flags.push('other_branch');
    const loc = evaluateLocation(branch, req.body?.location, settings);
    flags.push(...loc.flags);
    if (loc.status === 'outside') await raiseAlert(ctx, 'outside_geofence', 'low', auth.user.id, { distanceM: loc.distance }, branch.id);
    if (await implausibleTravel(ctx, auth.user.id, branch, settings)) {
      flags.push('implausible_travel');
      await raiseAlert(ctx, 'implausible_travel', 'high', auth.user.id, { toBranch: branch.code }, branch.id);
    }
    const recentFailures = await one(ctx.db, 'SELECT COUNT(*) AS n FROM scan_failures WHERE user_id = ? AND created_at > ?', auth.user.id, ctx.now() - 10 * 60_000);
    if (Number(recentFailures?.n) >= 3) flags.push('recent_failed_scans');

    const next = await resolveNextEvent(ctx, auth.user, branch.id, branch.timezone, settings);
    if (next.outsideSchedule && settings.outside_schedule_policy === 'flag') flags.push('outside_schedule');

    const nonce = randomToken(32);
    const id = newId();
    const now = ctx.now();
    await tx(ctx.db, async () => {
      const reused = await one(ctx.db, 'SELECT 1 FROM scan_sessions WHERE qr_token_id = ? AND user_id = ?', qr.id, auth.user.id);
      if (reused) throw new HttpError(409, 'qr_reused', 'You already used this code. Wait for the next code on the screen.');
      if (qr.single_use && !await consumeQr(ctx, qr.id)) throw new HttpError(400, 'qr_used', 'This code was already used. Scan the new code on the screen.');
      await run(
        ctx.db,
        `INSERT INTO scan_sessions (id, user_id, auth_session_id, device_id, device_key_id, qr_token_id, branch_id, event_type, nonce_hash, status,
          risk_flags, location_status, distance_m, location_accuracy_m, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_selfie', ?, ?, ?, ?, ?, ?)`,
        id,
        auth.user.id,
        auth.session.id,
        device?.id ?? null,
        bound.device?.id ?? null,
        qr.id,
        branch.id,
        next.type,
        sha256(nonce),
        JSON.stringify(flags),
        loc.status,
        loc.distance,
        loc.accuracy,
        now,
        now + settings.scan_session_ttl_seconds * 1000,
      );
    });
    await audit(ctx, auth.actor, 'scan.started', { type: 'scan_session', id }, { eventType: next.type, branchId: branch.id, flags });
    res.json({
      scanSessionId: id,
      nonce,
      eventType: next.type,
      branchName: branch.name,
      expiresInSeconds: settings.scan_session_ttl_seconds,
      selfieRequired: !auth.user.selfie_exempt,
      exceptionsAllowed: settings.allow_selfie_exceptions || !!auth.user.selfie_exempt,
      openShiftSince: next.openShift?.effective_in_at ?? next.openShift?.clock_in_at ?? null,
      // Saves a round trip: the one-time challenge for signing the selfie (or exception) step.
      deviceChallenge: bound.device ? await issueChallenge(ctx, auth.user.id, 'request', bound.device.id) : null,
    });
  });

  r.post(
    '/scan/:id/selfie',
    express.raw({ type: ['image/jpeg'], limit: MAX_SELFIE_BYTES }),
    async (req, res) => {
      const { auth, scan } = await bindScanSession(ctx, req);
      await ctx.limiter.enforce(`selfie:${auth.user.id}`, 10, 60_000);
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw new HttpError(400, 'selfie_missing', 'No photo was received. Please take it again.');
      await claim(ctx, scan.id);
      let prepared;
      try {
        prepared = prepareSelfie(req.body);
      } catch (e) {
        await release(ctx, scan.id); // a bad capture can be retried within the same scan session
        await audit(ctx, auth.actor, 'scan.selfie_invalid', { type: 'scan_session', id: scan.id });
        throw e;
      }
      const settings = await getSettings(ctx);
      const next = await recheck(ctx, auth.user, scan, settings);
      const flags: string[] = JSON.parse(scan.risk_flags);
      const verification = flags.length && settings.scan_review_policy === 'manual' ? 'pending_review' : 'captured';
      let rec;
      try {
        await writeSelfieFile(ctx, prepared.id, prepared.storageKey, prepared.stripped);
        rec = await tx(ctx.db, async () => {
          await run(
            ctx.db,
            'INSERT INTO selfies (id, user_id, scan_session_id, storage_key, sha256, byte_size, width, height, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            prepared.id,
            auth.user.id,
            scan.id,
            prepared.storageKey,
            prepared.sha256,
            prepared.stripped.length,
            prepared.width,
            prepared.height,
            ctx.now(),
          );
          const out = await recordEvent(ctx, {
            user: auth.user,
            branchId: scan.branch_id,
            tz: (await one(ctx.db, 'SELECT timezone FROM branches WHERE id = ?', scan.branch_id))!.timezone,
            scanSessionId: scan.id,
            next,
            verificationStatus: verification,
            riskFlags: flags,
            selfieId: prepared.id,
          });
          await run(ctx.db, "UPDATE scan_sessions SET status = 'completed', completed_at = ? WHERE id = ?", ctx.now(), scan.id);
          return out;
        });
      } catch (e) {
        await removeSelfieFile(ctx, prepared.storageKey);
        await reject(ctx, scan.id, e instanceof HttpError ? e.code : 'error');
        throw e;
      }
      await audit(ctx, auth.actor, `attendance.${scan.event_type}`, { type: 'event', id: rec.eventId }, { verification, flags });
      res.json(await resultPayload(ctx, scan, rec, verification, flags, settings));
    },
  );

  r.post('/scan/:id/exception', async (req, res) => {
    const { auth, scan } = await bindScanSession(ctx, req);
    const settings = await getSettings(ctx);
    const category = oneOf(req.body?.category, 'category', EXCEPTION_CATEGORIES);
    if (category === 'standing_exemption' ? !auth.user.selfie_exempt : !settings.allow_selfie_exceptions) {
      throw new HttpError(403, 'exception_not_allowed', 'Photo exceptions are not enabled. Ask an Admin for help.');
    }
    const note =
      category === 'standing_exemption'
        ? `Standing exemption: ${auth.user.selfie_exempt_reason ?? ''}`.slice(0, 500)
        : str(req.body?.note, 'note', { min: 5, max: 500 });
    await claim(ctx, scan.id);
    const next = await recheck(ctx, auth.user, scan, settings);
    const flags: string[] = JSON.parse(scan.risk_flags);
    let rec;
    try {
      rec = await tx(ctx.db, async () => {
        const out = await recordEvent(ctx, {
          user: auth.user,
          branchId: scan.branch_id,
          tz: (await one(ctx.db, 'SELECT timezone FROM branches WHERE id = ?', scan.branch_id))!.timezone,
          scanSessionId: scan.id,
          next,
          verificationStatus: 'exception',
          riskFlags: flags,
          selfieId: null,
          exceptionCategory: category,
          exceptionNote: note,
        });
        await run(ctx.db, "UPDATE scan_sessions SET status = 'completed', completed_at = ? WHERE id = ?", ctx.now(), scan.id);
        return out;
      });
    } catch (e) {
      await reject(ctx, scan.id, e instanceof HttpError ? e.code : 'error');
      throw e;
    }
    await audit(ctx, auth.actor, 'attendance.selfie_exception', { type: 'event', id: rec.eventId }, { category, eventType: scan.event_type });
    res.json(await resultPayload(ctx, scan, rec, 'exception', flags, settings));
  });

  r.post('/scan/:id/cancel', async (req, res) => {
    const { scan } = await bindScanSession(ctx, req, false);
    await run(ctx.db, "UPDATE scan_sessions SET status = 'rejected', failure_reason = 'cancelled', completed_at = ? WHERE id = ? AND status = 'awaiting_selfie'", ctx.now(), scan.id);
    res.json({ ok: true });
  });

  return r;
}
