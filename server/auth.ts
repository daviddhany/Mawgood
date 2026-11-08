import { Router, type Request, type Response } from 'express';
import QRCode from 'qrcode';
import { audit, raiseAlert } from './audit.ts';
import type { Ctx } from './context.ts';
import { HttpError } from './context.ts';
import {
  base32Encode,
  decryptField,
  encryptField,
  hashPassword,
  newId,
  passwordPolicyError,
  randomToken,
  sha256,
  verifyPassword,
  verifyTotp,
} from './crypto.ts';
import { one, run, type Row } from './db.ts';
import { noteLoginDevice } from './devicekeys.ts';
import { ensureDeviceToken, registerDevice } from './devices.ts';
import {
  ADMIN_ROLES,
  clearCookie,
  clientIp,
  cookieNames,
  gateState,
  getAuth,
  isMobileClient,
  maybeAuth,
  rateLimit,
  requireAuth,
  setCookie,
  str,
  type Role,
} from './http.ts';
import { getSettings } from './settings.ts';

let dummyHash: Promise<string> | null = null;

export function publicUser(u: Row) {
  return {
    id: u.id,
    employeeNumber: u.employee_number,
    email: u.email,
    fullName: u.full_name,
    role: u.role as Role,
    status: u.status,
    branchId: u.branch_id,
    departmentId: u.department_id,
    scheduleId: u.schedule_id,
    canReviewSelfies: !!u.can_review_selfies || u.role === 'super_admin',
    selfieExempt: !!u.selfie_exempt,
    mfaEnabled: !!u.totp_enabled,
    noticeAcknowledged: !!u.notice_ack_at,
    locale: u.locale,
  };
}

function totpAad(userId: string) {
  return `totp:${userId}`;
}

export async function createSession(ctx: Ctx, req: Request, res: Response, user: Row, deviceId: string | null): Promise<{ session: Row; token: string }> {
  const settings = await getSettings(ctx);
  const now = ctx.now();
  const token = randomToken(32);
  const id = newId();
  const needsMfa = settings.require_mfa_for_admins && ADMIN_ROLES.includes(user.role);
  const mfaState = user.totp_enabled ? 'pending' : needsMfa ? 'enroll' : 'ok';
  // A reception screen runs all day at the front desk; it stays signed in for 30 days (it still
  // signs out on deactivation, password reset or "sign out everywhere").
  const sessionHours = user.role === 'reception' ? 30 * 24 : settings.session_absolute_hours;
  await run(
    ctx.db,
    `INSERT INTO sessions (id, token_hash, user_id, csrf_token, mfa_state, device_id, ip, user_agent, created_at, last_seen_at, auth_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    sha256(token),
    user.id,
    randomToken(24),
    mfaState,
    deviceId,
    clientIp(req),
    String(req.headers['user-agent'] ?? '').slice(0, 300),
    now,
    now,
    now,
    now + sessionHours * 3600_000,
  );
  if (!isMobileClient(req)) setCookie(ctx, res, cookieNames(ctx).session, token, sessionHours * 3600);
  return { session: (await one(ctx.db, 'SELECT * FROM sessions WHERE id = ?', id))!, token };
}

export async function revokeUserSessions(ctx: Ctx, userId: string, reason: string, exceptSessionId?: string): Promise<number> {
  const r = await run(
    ctx.db,
    'UPDATE sessions SET revoked_at = ?, revoked_reason = ? WHERE user_id = ? AND revoked_at IS NULL AND id != ?',
    ctx.now(),
    reason,
    userId,
    exceptSessionId ?? '',
  );
  return Number(r.changes);
}

async function checkTotp(ctx: Ctx, user: Row, code: unknown): Promise<boolean> {
  if (!user.totp_secret_enc || typeof code !== 'string') return false;
  const secret = decryptField(ctx.config.fieldKey, user.totp_secret_enc, totpAad(user.id));
  const step = verifyTotp(secret, code.replace(/\s/g, ''), ctx.now(), user.totp_last_step ?? null);
  if (step === null) return false;
  await run(ctx.db, 'UPDATE users SET totp_last_step = ? WHERE id = ?', step, user.id);
  return true;
}

export async function mePayload(ctx: Ctx, req: Request) {
  const auth = getAuth(req);
  const settings = await getSettings(ctx);
  return {
    user: publicUser(auth.user),
    csrfToken: auth.session.csrf_token,
    gate: gateState(auth),
    reauthRequired: !!auth.session.reauth_required,
    org: {
      name: settings.org_name,
      timezone: settings.org_timezone,
      selfieRetentionDays: settings.selfie_retention_days,
      allowSelfieExceptions: settings.allow_selfie_exceptions,
    },
  };
}

export function authRoutes(ctx: Ctx): Router {
  const r = Router();
  const ipKey = (req: Request) => clientIp(req);

  r.post('/auth/login', rateLimit(ctx, 'login-ip', 30, 15 * 60_000, ipKey), async (req, res) => {
    const email = str(req.body?.email, 'email', { max: 254 }).toLowerCase();
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    await ctx.limiter.enforce(`login-acct:${email}`, 10, 15 * 60_000);
    const settings = await getSettings(ctx);
    const user = await one(ctx.db, 'SELECT * FROM users WHERE email = ?', email);
    const now = ctx.now();
    const fail = () => new HttpError(401, 'invalid_credentials', 'Email or password is incorrect.');

    if (!user) {
      dummyHash ??= hashPassword('dummy-password-for-timing', ctx.config.scryptN);
      await verifyPassword(password, await dummyHash);
      throw fail();
    }
    if (user.locked_until && user.locked_until > now) {
      throw new HttpError(423, 'account_locked', 'Too many failed attempts. Try again later or contact an Admin.');
    }
    const ok = await verifyPassword(password, user.password_hash);
    if (!ok) {
      const count = user.failed_login_count + 1;
      const lock = count >= settings.login_lockout_threshold;
      await run(
        ctx.db,
        'UPDATE users SET failed_login_count = ?, locked_until = ? WHERE id = ?',
        lock ? 0 : count,
        lock ? now + settings.login_lockout_minutes * 60_000 : null,
        user.id,
      );
      await audit(ctx, { id: null, role: null, ip: clientIp(req) }, 'auth.login_failed', { type: 'user', id: user.id });
      if (lock) await raiseAlert(ctx, 'account_locked', 'medium', user.id, { minutes: settings.login_lockout_minutes });
      throw fail();
    }
    if (user.status !== 'active') {
      await audit(ctx, { id: user.id, role: user.role, ip: clientIp(req) }, 'auth.login_blocked_inactive', { type: 'user', id: user.id });
      throw new HttpError(403, 'account_inactive', 'This account is deactivated. Contact an Admin.');
    }
    if (user.role === 'reception' && isMobileClient(req)) {
      throw new HttpError(403, 'reception_web_only', 'Reception accounts open the QR screen in a web browser, not in the app.');
    }
    await run(ctx.db, 'UPDATE users SET failed_login_count = 0, locked_until = NULL WHERE id = ?', user.id);

    // Replace any existing session (prevents session fixation).
    const old = maybeAuth(req);
    if (old) await run(ctx.db, "UPDATE sessions SET revoked_at = ?, revoked_reason = 'replaced' WHERE id = ?", now, old.session.id);

    const deviceToken = ensureDeviceToken(ctx, req, res);
    const device = await registerDevice(ctx, user, deviceToken, req.headers['user-agent']);
    const { session, token } = await createSession(ctx, req, res, user, device.id);
    // One active sign-in per employee: sharing a password logs the owner out, so it can't go unnoticed.
    if (settings.single_session && user.role === 'employee') {
      const ended = await revokeUserSessions(ctx, user.id, 'signed_in_elsewhere', session.id);
      if (ended) await audit(ctx, { id: user.id, role: user.role, ip: clientIp(req) }, 'auth.other_sessions_ended', { type: 'user', id: user.id }, { sessions: ended });
    }
    await audit(ctx, { id: user.id, role: user.role, ip: clientIp(req) }, 'auth.login', { type: 'session', id: session.id }, { deviceStatus: device.status });
    const mobile = isMobileClient(req);
    (req as any).auth = { session, user, actor: { id: user.id, role: user.role }, via: mobile ? 'bearer' : 'cookie' };
    // The app stores these in the OS secure store (Keychain / Keystore); browsers get HttpOnly cookies instead.
    await noteLoginDevice(ctx, req, user, { id: user.id, role: user.role, ip: clientIp(req) });
    res.json(mobile ? { ...(await mePayload(ctx, req)), sessionToken: token, deviceToken } : await mePayload(ctx, req));
  });

  r.post('/auth/mfa/verify', requireAuth(undefined, { allowGate: ['mfa_pending'] }), async (req, res) => {
    const auth = getAuth(req);
    if (auth.session.mfa_state !== 'pending') throw new HttpError(400, 'mfa_not_pending');
    const rl = await ctx.limiter.hit(`mfa:${auth.session.id}`, 5, 15 * 60_000);
    if (!rl.allowed) {
      await run(ctx.db, "UPDATE sessions SET revoked_at = ?, revoked_reason = 'mfa_failures' WHERE id = ?", ctx.now(), auth.session.id);
      await raiseAlert(ctx, 'repeated_failed_mfa', 'medium', auth.user.id);
      clearCookie(ctx, res, cookieNames(ctx).session);
      throw new HttpError(401, 'unauthenticated', 'Too many incorrect codes. Please sign in again.');
    }
    if (!await checkTotp(ctx, auth.user, req.body?.code)) throw new HttpError(401, 'invalid_mfa_code', 'That code is not correct.');
    await run(ctx.db, "UPDATE sessions SET mfa_state = 'ok', auth_at = ? WHERE id = ?", ctx.now(), auth.session.id);
    auth.session.mfa_state = 'ok';
    await audit(ctx, auth.actor, 'auth.mfa_verified', { type: 'session', id: auth.session.id });
    res.json(await mePayload(ctx, req));
  });

  r.post('/auth/mfa/setup', requireAuth(undefined, { allowGate: ['mfa_enroll'] }), async (req, res) => {
    const auth = getAuth(req);
    if (auth.user.totp_enabled) throw new HttpError(400, 'mfa_already_enabled');
    const secret = base32Encode(Buffer.from(randomToken(20), 'base64url').subarray(0, 20));
    await run(ctx.db, 'UPDATE users SET totp_secret_enc = ?, totp_last_step = NULL WHERE id = ?', encryptField(ctx.config.fieldKey, secret, totpAad(auth.user.id)), auth.user.id);
    const issuer = encodeURIComponent((await getSettings(ctx)).org_name);
    const uri = `otpauth://totp/${issuer}:${encodeURIComponent(auth.user.email)}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;
    const svg = await QRCode.toString(uri, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ qrSvg: svg, manualKey: secret });
  });

  r.post('/auth/mfa/enable', requireAuth(undefined, { allowGate: ['mfa_enroll'] }), async (req, res) => {
    const auth = getAuth(req);
    await ctx.limiter.enforce(`mfa-enable:${auth.session.id}`, 10, 15 * 60_000);
    if (auth.user.totp_enabled) throw new HttpError(400, 'mfa_already_enabled');
    if (!await checkTotp(ctx, auth.user, req.body?.code)) throw new HttpError(401, 'invalid_mfa_code', 'That code is not correct.');
    await run(ctx.db, 'UPDATE users SET totp_enabled = 1, updated_at = ? WHERE id = ?', ctx.now(), auth.user.id);
    await run(ctx.db, "UPDATE sessions SET mfa_state = 'ok', auth_at = ? WHERE id = ?", ctx.now(), auth.session.id);
    auth.user.totp_enabled = 1;
    auth.session.mfa_state = 'ok';
    await audit(ctx, auth.actor, 'auth.mfa_enabled', { type: 'user', id: auth.user.id });
    res.json(await mePayload(ctx, req));
  });

  r.post('/auth/password', requireAuth(undefined, { allowGate: ['password_change'] }), async (req, res) => {
    const auth = getAuth(req);
    await ctx.limiter.enforce(`pwchange:${auth.user.id}`, 10, 15 * 60_000);
    const current = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
    const next = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
    if (!(await verifyPassword(current, auth.user.password_hash))) throw new HttpError(401, 'invalid_credentials', 'Current password is incorrect.');
    const policy = passwordPolicyError(next, auth.user.email);
    if (policy) throw new HttpError(400, policy, 'The new password does not meet the requirements.');
    if (current === next) throw new HttpError(400, 'password_reused', 'Choose a password different from the current one.');
    const hash = await hashPassword(next, ctx.config.scryptN);
    await run(ctx.db, 'UPDATE users SET password_hash = ?, must_change_password = 0, password_changed_at = ?, updated_at = ? WHERE id = ?', hash, ctx.now(), ctx.now(), auth.user.id);
    await revokeUserSessions(ctx, auth.user.id, 'password_changed', auth.session.id);
    await run(ctx.db, 'UPDATE sessions SET auth_at = ? WHERE id = ?', ctx.now(), auth.session.id);
    auth.user.must_change_password = 0;
    await audit(ctx, auth.actor, 'auth.password_changed', { type: 'user', id: auth.user.id });
    res.json(await mePayload(ctx, req));
  });

  r.post('/auth/reauth', requireAuth(), async (req, res) => {
    const auth = getAuth(req);
    await ctx.limiter.enforce(`reauth:${auth.session.id}`, 5, 15 * 60_000);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!(await verifyPassword(password, auth.user.password_hash))) {
      await audit(ctx, auth.actor, 'auth.reauth_failed', { type: 'user', id: auth.user.id });
      throw new HttpError(401, 'invalid_credentials', 'Password is incorrect.');
    }
    if (auth.user.totp_enabled && !await checkTotp(ctx, auth.user, req.body?.code)) {
      throw new HttpError(401, 'invalid_mfa_code', 'That code is not correct.');
    }
    await run(ctx.db, 'UPDATE sessions SET auth_at = ?, reauth_required = 0 WHERE id = ?', ctx.now(), auth.session.id);
    await audit(ctx, auth.actor, 'auth.reauthenticated', { type: 'session', id: auth.session.id });
    res.json({ ok: true });
  });

  r.post('/auth/logout', async (req, res) => {
    const auth = maybeAuth(req);
    if (auth) {
      await run(ctx.db, "UPDATE sessions SET revoked_at = ?, revoked_reason = 'logout' WHERE id = ?", ctx.now(), auth.session.id);
      await audit(ctx, auth.actor, 'auth.logout', { type: 'session', id: auth.session.id });
    }
    clearCookie(ctx, res, cookieNames(ctx).session);
    res.json({ ok: true });
  });

  r.post('/auth/logout-all', requireAuth(), async (req, res) => {
    const auth = getAuth(req);
    const n = await revokeUserSessions(ctx, auth.user.id, 'logout_all');
    await audit(ctx, auth.actor, 'auth.logout_all', { type: 'user', id: auth.user.id }, { sessions: n });
    clearCookie(ctx, res, cookieNames(ctx).session);
    res.json({ ok: true });
  });

  r.get('/me', async (req, res) => {
    if (!maybeAuth(req)) throw new HttpError(401, 'unauthenticated', 'Please sign in.');
    res.json(await mePayload(ctx, req));
  });

  return r;
}
