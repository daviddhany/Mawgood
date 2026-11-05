import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Actor } from './audit.ts';
import type { Ctx } from './context.ts';
import { HttpError } from './context.ts';
import { safeEqual, sha256 } from './crypto.ts';
import { one, run, type Row } from './db.ts';
import { getSettings } from './settings.ts';

export type Role = 'employee' | 'admin' | 'super_admin' | 'reception';
export type Auth = { session: Row; user: Row; actor: Actor; via: 'cookie' | 'bearer' };

export function cookieNames(ctx: Ctx) {
  const p = ctx.config.secureCookies ? '__Host-' : '';
  return { session: `${p}hadir_sid`, device: `${p}hadir_dev`, display: `${p}hadir_display` };
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k && !(k in out)) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        /* ignore malformed cookie */
      }
    }
  }
  return out;
}

export function setCookie(ctx: Ctx, res: Response, name: string, value: string, maxAgeSeconds: number): void {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAgeSeconds}`];
  if (ctx.config.secureCookies) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

export function clearCookie(ctx: Ctx, res: Response, name: string): void {
  setCookie(ctx, res, name, '', 0);
}

export function cookies(req: Request): Record<string, string> {
  return ((req as any)._cookies ??= parseCookies(req.headers.cookie));
}

export function clientIp(req: Request): string {
  return req.ip ?? req.socket.remoteAddress ?? 'unknown';
}

export function getAuth(req: Request): Auth {
  const a = (req as any).auth as Auth | undefined;
  if (!a) throw new HttpError(401, 'unauthenticated', 'Please sign in.');
  return a;
}

/** The native app identifies itself so the server uses header tokens instead of browser cookies. */
export function isMobileClient(req: Request): boolean {
  return req.headers['x-hadir-client'] === 'mobile';
}

function bearerToken(req: Request): string | undefined {
  const h = req.headers.authorization;
  const m = typeof h === 'string' ? /^Bearer ([A-Za-z0-9_-]{43})$/.exec(h) : null;
  return m?.[1];
}

export function maybeAuth(req: Request): Auth | undefined {
  return (req as any).auth;
}

/**
 * Resolves the server-side session from a Bearer token (mobile app) or the session cookie (web).
 * Expired/revoked sessions are ignored.
 */
export function sessionLoader(ctx: Ctx): RequestHandler {
  return async (req, _res, next) => {
    const bearer = bearerToken(req);
    const token = bearer ?? cookies(req)[cookieNames(ctx).session];
    if (!token) return next();
    const session = await one(ctx.db, 'SELECT * FROM sessions WHERE token_hash = ? AND revoked_at IS NULL', sha256(token));
    if (!session) return next();
    const now = ctx.now();
    const settings = await getSettings(ctx);
    if (now > session.expires_at || now - session.last_seen_at > settings.session_idle_minutes * 60_000) {
      await run(ctx.db, "UPDATE sessions SET revoked_at = ?, revoked_reason = 'expired' WHERE id = ?", now, session.id);
      return next();
    }
    const user = await one(ctx.db, 'SELECT * FROM users WHERE id = ?', session.user_id);
    if (!user || user.status !== 'active') {
      await run(ctx.db, "UPDATE sessions SET revoked_at = ?, revoked_reason = 'user_inactive' WHERE id = ?", now, session.id);
      return next();
    }
    if (now - session.last_seen_at > 30_000) await run(ctx.db, 'UPDATE sessions SET last_seen_at = ? WHERE id = ?', now, session.id);
    (req as any).auth = { session, user, actor: { id: user.id, role: user.role, ip: clientIp(req) }, via: bearer ? 'bearer' : 'cookie' } satisfies Auth;
    next();
  };
}

/** CSRF: state-changing requests need a same-origin Origin (when sent) and the session's CSRF token. */
export function csrfGuard(ctx: Ctx): RequestHandler {
  return (req, _res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    const origin = req.headers.origin;
    if (origin && origin !== ctx.config.appOrigin && !ctx.config.devCorsOrigins.includes(origin)) throw new HttpError(403, 'bad_origin', 'Request blocked.');
    const auth = maybeAuth(req);
    // Login and display pairing replace any existing session, so they rely on SameSite + Origin.
    const exempt = req.path === '/auth/login' || req.path === '/display/pair';
    // Bearer tokens are never attached by a browser automatically, so they cannot be forged cross-site.
    if (auth && !exempt && auth.via === 'cookie') {
      const sent = req.headers['x-csrf-token'];
      if (typeof sent !== 'string' || !safeEqual(sent, auth.session.csrf_token)) {
        throw new HttpError(403, 'csrf_failed', 'Your session needs a refresh. Reload the page and try again.');
      }
    }
    next();
  };
}

export type GateState = 'ok' | 'password_change' | 'mfa_pending' | 'mfa_enroll';

export function gateState(auth: Auth): GateState {
  if (auth.session.mfa_state === 'pending') return 'mfa_pending';
  if (auth.user.must_change_password) return 'password_change';
  if (auth.session.mfa_state === 'enroll') return 'mfa_enroll';
  return 'ok';
}

export function requireAuth(roles?: Role[], opts: { allowGate?: GateState[] } = {}): RequestHandler {
  return (req, _res, next) => {
    const auth = getAuth(req);
    const gate = gateState(auth);
    if (gate !== 'ok' && !(opts.allowGate ?? []).includes(gate)) {
      throw new HttpError(403, 'gate_' + gate, 'Finish signing in first.', { gate });
    }
    if (roles && !roles.includes(auth.user.role)) throw new HttpError(403, 'forbidden', 'You do not have access to this.');
    next();
  };
}

export const ADMIN_ROLES: Role[] = ['admin', 'super_admin'];
export const SUPER_ROLES: Role[] = ['super_admin'];
/** Everyone who clocks in and out. Reception accounts only display the workplace QR code. */
export const ATTENDANCE_ROLES: Role[] = ['employee', 'admin', 'super_admin'];

/** Sensitive actions need a password (and MFA) confirmation within the last 15 minutes. */
export function requireRecentAuth(ctx: Ctx, minutes = 15): RequestHandler {
  return (req, _res, next) => {
    const auth = getAuth(req);
    if (ctx.now() - auth.session.auth_at > minutes * 60_000) {
      throw new HttpError(401, 'reauth_required', 'Please confirm your password to continue.');
    }
    next();
  };
}

export function rateLimit(ctx: Ctx, name: string, limit: number, windowMs: number, keyFn: (req: Request) => string): RequestHandler {
  return async (req, _res, next) => {
    await ctx.limiter.enforce(`${name}:${keyFn(req)}`, limit, windowMs);
    next();
  };
}

export function securityHeaders(ctx: Ctx): RequestHandler {
  return (_req, res, next) => {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(self), geolocation=(self), microphone=(), payment=(), usb=()');
    if (ctx.config.secureCookies) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  };
}

/**
 * Development-only CORS for Expo web previews. Only origins listed in DEV_CORS_ORIGINS get headers,
 * cookies are never allowed cross-origin, and loadConfig refuses this setting in production.
 */
export function devCors(ctx: Ctx): RequestHandler {
  return (req, res, next) => {
    const origin = req.headers.origin;
    if (!origin || !ctx.config.devCorsOrigins.includes(origin)) return next();
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Hadir-Client, X-Device-Token, X-Scan-Nonce');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  };
}

export function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Cache-Control', 'no-store');
  next();
}

export function errorHandler(ctx: Ctx) {
  return (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      if (err.status === 429 && err.extra?.retryAfterSeconds) res.setHeader('Retry-After', String(err.extra.retryAfterSeconds));
      res.status(err.status).json({ error: { code: err.code, message: err.message, ...(err.extra ?? {}) } });
      return;
    }
    const e = err as any;
    if (e?.type === 'entity.too.large') {
      res.status(413).json({ error: { code: 'too_large', message: 'The upload is too large.' } });
      return;
    }
    if (e?.type === 'entity.parse.failed') {
      res.status(400).json({ error: { code: 'invalid_json', message: 'The request could not be read.' } });
      return;
    }
    // Never leak internals (paths, SQL, image data) to the client.
    if (ctx.config.env !== 'test') console.error('[error]', e?.stack ?? e);
    res.status(500).json({ error: { code: 'server_error', message: 'Something went wrong. Please try again.' } });
  };
}

// ---------- Input validation helpers ----------

export function str(v: unknown, field: string, opts: { min?: number; max?: number; optional?: boolean } = {}): string {
  if (v === undefined || v === null || v === '') {
    if (opts.optional) return '';
    throw new HttpError(400, 'invalid_input', `${field} is required`, { field });
  }
  if (typeof v !== 'string') throw new HttpError(400, 'invalid_input', `${field} must be text`, { field });
  const s = v.trim();
  if (s.length < (opts.min ?? (opts.optional ? 0 : 1)) || s.length > (opts.max ?? 500)) {
    throw new HttpError(400, 'invalid_input', `${field} has an invalid length`, { field });
  }
  return s;
}

export function reason(v: unknown): string {
  if (typeof v !== 'string' || v.trim().length < 5) {
    throw new HttpError(400, 'reason_required', 'A reason of at least 5 characters is required.', { field: 'reason' });
  }
  return str(v, 'reason', { max: 1000 });
}

export function oneOf<T extends string>(v: unknown, field: string, values: readonly T[]): T {
  if (typeof v !== 'string' || !values.includes(v as T)) throw new HttpError(400, 'invalid_input', `${field} is invalid`, { field });
  return v as T;
}

export function intIn(v: unknown, field: string, min: number, max: number): number {
  if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) throw new HttpError(400, 'invalid_input', `${field} is invalid`, { field });
  return v as number;
}

export function bool(v: unknown, field: string): boolean {
  if (typeof v !== 'boolean') throw new HttpError(400, 'invalid_input', `${field} must be true or false`, { field });
  return v;
}

export function idParam(v: unknown): string {
  if (typeof v !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(v)) throw new HttpError(404, 'not_found', 'Not found.');
  return v;
}
