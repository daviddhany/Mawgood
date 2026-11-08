import type { Request, Response } from 'express';
import { raiseAlert } from './audit.ts';
import type { Ctx } from './context.ts';
import { newId, randomToken, sha256 } from './crypto.ts';
import { one, run, type Row } from './db.ts';
import { cookieNames, cookies, isMobileClient, maybeAuth, setCookie } from './http.ts';

const DEVICE_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/**
 * "Trusted device" = a random credential this app generates and stores in an HttpOnly cookie.
 * It is a risk signal only: cookies can be cleared, and a determined person can copy them.
 * We never read MAC addresses or build invasive fingerprints.
 */
export function ensureDeviceToken(ctx: Ctx, req: Request, res: Response): string {
  if (isMobileClient(req)) {
    // The mobile app keeps its device credential in the OS secure store and sends it as a header.
    const sent = req.headers['x-device-token'];
    return typeof sent === 'string' && DEVICE_TOKEN_RE.test(sent) ? sent : randomToken(32);
  }
  const name = cookieNames(ctx).device;
  let token = cookies(req)[name];
  if (!token || !DEVICE_TOKEN_RE.test(token)) {
    token = randomToken(32);
    cookies(req)[name] = token;
  }
  // Refresh the cookie lifetime on every login (400 days is the browser maximum).
  setCookie(ctx, res, name, token, 400 * 24 * 3600);
  return token;
}

export function deviceLabel(ua: string | undefined): string {
  if (!ua) return 'Unknown browser';
  const app = /HadirMobile\/[\d.]+ \((ios|android)\)/i.exec(ua);
  if (app) return `Mawgood app on ${app[1].toLowerCase() === 'ios' ? 'iOS' : 'Android'}`;
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : 'Unknown OS';
  return `${browser} on ${os}`;
}

export async function registerDevice(ctx: Ctx, user: Row, token: string, ua: string | undefined): Promise<Row> {
  const now = ctx.now();
  const hash = sha256(token);
  const existing = await one(ctx.db, 'SELECT * FROM devices WHERE user_id = ? AND token_hash = ?', user.id, hash);
  if (existing) {
    await run(ctx.db, 'UPDATE devices SET last_seen_at = ? WHERE id = ?', now, existing.id);
    return existing;
  }
  const others = await one(
    ctx.db,
    "SELECT COUNT(DISTINCT user_id) AS n FROM devices WHERE token_hash = ? AND user_id != ? AND status != 'revoked' AND last_seen_at > ?",
    hash,
    user.id,
    now - 30 * 86400_000,
  );
  if (Number(others?.n ?? 0) > 0) {
    await raiseAlert(ctx, 'shared_device', 'medium', user.id, { otherAccounts: Number(others!.n) });
  }
  const hasTrusted = await one(ctx.db, "SELECT 1 FROM devices WHERE user_id = ? AND status = 'trusted'", user.id);
  // Only a brand-new account's very first device is trusted automatically. A later device, including
  // one replacing a removed phone, waits for an Admin, so a colleague can't slip in after a removal.
  const hadDevices = await one(ctx.db, 'SELECT 1 FROM devices WHERE user_id = ?', user.id);
  // Trust on first use: the very first browser an employee signs in with is trusted; later ones
  // are "pending" until an Admin approves them (the device replacement process).
  const status = hadDevices ? 'pending' : 'trusted';
  const id = newId();
  await run(
    ctx.db,
    'INSERT INTO devices (id, user_id, token_hash, label, status, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    id,
    user.id,
    hash,
    deviceLabel(ua),
    status,
    now,
    now,
  );
  if (hadDevices) await raiseAlert(ctx, 'new_device', hasTrusted ? 'low' : 'medium', user.id, { label: deviceLabel(ua) });
  return (await one(ctx.db, 'SELECT * FROM devices WHERE id = ?', id))!;
}

export async function currentDevice(ctx: Ctx, req: Request, userId: string): Promise<Row | undefined> {
  const header = req.headers['x-device-token'];
  const token = maybeAuth(req)?.via === 'bearer' ? (typeof header === 'string' ? header : undefined) : cookies(req)[cookieNames(ctx).device];
  if (!token) return undefined;
  return await one(ctx.db, 'SELECT * FROM devices WHERE user_id = ? AND token_hash = ?', userId, sha256(token));
}
