import { Router, type Request } from 'express';
import QRCode from 'qrcode';
import { audit, type Actor } from './audit.ts';
import type { Ctx } from './context.ts';
import { HttpError } from './context.ts';
import { hmac, newId, randomToken, safeEqual, sha256 } from './crypto.ts';
import { one, run, type Row } from './db.ts';
import { clientIp, cookieNames, cookies, gateState, maybeAuth, noStore, rateLimit, setCookie, str } from './http.ts';
import { getSettings } from './settings.ts';

/**
 * Workplace QR token format:  H1.<id>.<exp>.<sig>
 *   id  = 128 random bits (base64url) - unpredictable, primary key in qr_tokens
 *   exp = expiry, unix seconds in base36
 *   sig = HMAC-SHA256(QR_SIGNING_KEY, "H1.<id>.<exp>") truncated to 128 bits
 * The server checks the signature, expiry and the database row (revocation, single use, branch).
 * The browser rotating the image is cosmetic; only this validation matters.
 */
const TOKEN_RE = /^H1\.([A-Za-z0-9_-]{22})\.([0-9a-z]{1,10})\.([A-Za-z0-9_-]{22})$/;

function sign(ctx: Ctx, body: string): string {
  return hmac(ctx.config.qrSigningKey, body).subarray(0, 16).toString('base64url');
}

function tokenString(ctx: Ctx, id: string, expiresAt: number): string {
  const body = `H1.${id}.${Math.ceil(expiresAt / 1000).toString(36)}`;
  return `${body}.${sign(ctx, body)}`;
}

export async function issueToken(ctx: Ctx, display: Row): Promise<{ token: string; displayUntil: number; expiresAt: number }> {
  const now = ctx.now();
  const settings = await getSettings(ctx);
  const current = await one(
    ctx.db,
    'SELECT * FROM qr_tokens WHERE display_id = ? AND display_until > ? AND consumed_at IS NULL ORDER BY issued_at DESC LIMIT 1',
    display.id,
    now,
  );
  if (current) return { token: tokenString(ctx, current.id, current.expires_at), displayUntil: current.display_until, expiresAt: current.expires_at };

  const branch = (await one(ctx.db, 'SELECT * FROM branches WHERE id = ?', display.branch_id))!;
  const id = randomToken(16);
  const displayUntil = now + settings.qr_refresh_seconds * 1000;
  // Grace keeps the previous code valid for a few seconds so a scan taken right at refresh still works.
  const expiresAt = displayUntil + settings.qr_grace_seconds * 1000;
  const token = tokenString(ctx, id, expiresAt);
  await run(
    ctx.db,
    'INSERT INTO qr_tokens (id, branch_id, display_id, nonce_hash, issued_at, display_until, expires_at, single_use) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    id,
    display.branch_id,
    display.id,
    sha256(token),
    now,
    displayUntil,
    expiresAt,
    branch.qr_single_use ? 1 : 0,
  );
  return { token, displayUntil, expiresAt };
}

export type QrFailure = 'qr_invalid' | 'qr_expired' | 'qr_used';

export async function validateQr(ctx: Ctx, raw: unknown): Promise<Row> {
  const fail = (code: QrFailure) => {
    const messages: Record<QrFailure, string> = {
      qr_invalid: 'This is not a valid workplace code.',
      qr_expired: 'This code has expired. Scan the code currently on the screen.',
      qr_used: 'This code was already used. Scan the new code on the screen.',
    };
    return new HttpError(400, code, messages[code]);
  };
  if (typeof raw !== 'string' || raw.length > 128) throw fail('qr_invalid');
  const m = TOKEN_RE.exec(raw.trim());
  if (!m) throw fail('qr_invalid');
  const [, id, exp36, sig] = m;
  if (!safeEqual(sign(ctx, `H1.${id}.${exp36}`), sig)) throw fail('qr_invalid');
  const now = ctx.now();
  if (parseInt(exp36, 36) * 1000 < now) throw fail('qr_expired');
  const row = await one(
    ctx.db,
    `SELECT q.*, d.status AS display_status, b.active AS branch_active FROM qr_tokens q
     JOIN display_devices d ON d.id = q.display_id JOIN branches b ON b.id = q.branch_id WHERE q.id = ?`,
    id,
  );
  if (!row || !safeEqual(row.nonce_hash, sha256(raw.trim()))) throw fail('qr_invalid');
  if (row.display_status !== 'active' || !row.branch_active) throw fail('qr_invalid');
  if (row.expires_at < now) throw fail('qr_expired');
  if (row.single_use && row.consumed_at) throw fail('qr_used');
  return row;
}

/** Atomically consumes a single-use token. Returns false if someone else consumed it first. */
export async function consumeQr(ctx: Ctx, tokenId: string): Promise<boolean> {
  const r = await run(ctx.db, 'UPDATE qr_tokens SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL', ctx.now(), tokenId);
  return Number(r.changes) === 1;
}

export function normalizePairingCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export async function createDisplayPairing(ctx: Ctx, branchId: string, name: string, actor: Actor): Promise<{ id: string; pairingCode: string; expiresAt: number }> {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = Buffer.from(randomToken(10), 'base64url');
  let code = '';
  for (let i = 0; i < 10; i++) code += alphabet[bytes[i] % alphabet.length];
  const id = newId();
  const expiresAt = ctx.now() + 15 * 60_000;
  await run(
    ctx.db,
    "INSERT INTO display_devices (id, branch_id, name, pairing_code_hash, pairing_expires_at, status, created_by, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)",
    id,
    branchId,
    name,
    sha256(code),
    expiresAt,
    actor.id ?? actor.role ?? 'system',
    ctx.now(),
  );
  await audit(ctx, actor, 'display.pairing_created', { type: 'display', id }, { branchId, name });
  return { id, pairingCode: `${code.slice(0, 5)}-${code.slice(5)}`, expiresAt };
}

/**
 * A signed-in reception account shows its own branch's codes without a pairing code. It gets one
 * display record (created on first use, kept in step with the account's branch), so every issued
 * code stays traceable to that account.
 */
async function receptionDisplay(ctx: Ctx, user: Row): Promise<Row> {
  if (!user.branch_id) throw new HttpError(409, 'reception_no_branch', 'This reception account has no branch. Ask the Super Admin to assign one.');
  let display = await one(ctx.db, 'SELECT * FROM display_devices WHERE user_id = ?', user.id);
  if (!display) {
    const id = newId();
    await run(
      ctx.db,
      "INSERT INTO display_devices (id, branch_id, name, status, created_by, created_at, user_id) VALUES (?, ?, ?, 'active', ?, ?, ?)",
      id,
      user.branch_id,
      `Reception · ${user.full_name}`,
      user.id,
      ctx.now(),
      user.id,
    );
    display = (await one(ctx.db, 'SELECT * FROM display_devices WHERE id = ?', id))!;
  } else if (display.branch_id !== user.branch_id) {
    // Moved to another branch: codes for the old branch stop working at once.
    await run(ctx.db, 'UPDATE qr_tokens SET expires_at = LEAST(expires_at, ?) WHERE display_id = ?', ctx.now() - 1, display.id);
    await run(ctx.db, 'UPDATE display_devices SET branch_id = ? WHERE id = ?', user.branch_id, display.id);
    display = (await one(ctx.db, 'SELECT * FROM display_devices WHERE id = ?', display.id))!;
  }
  return display;
}

async function displayFromCookie(ctx: Ctx, req: Request): Promise<Row | undefined> {
  const auth = maybeAuth(req);
  if (auth && auth.user.role === 'reception' && gateState(auth) === 'ok') return await receptionDisplay(ctx, auth.user);
  const token = cookies(req)[cookieNames(ctx).display];
  if (!token) return undefined;
  return await one(ctx.db, "SELECT * FROM display_devices WHERE token_hash = ? AND status = 'active'", sha256(token));
}

export function displayRoutes(ctx: Ctx): Router {
  const r = Router();
  r.use('/display', noStore);

  r.post('/display/pair', rateLimit(ctx, 'pair', 10, 15 * 60_000, (req) => clientIp(req)), async (req, res) => {
    const code = normalizePairingCode(str(req.body?.code, 'code', { max: 20 }));
    const display = await one(
      ctx.db,
      "SELECT * FROM display_devices WHERE pairing_code_hash = ? AND status = 'pending' AND pairing_expires_at > ?",
      sha256(code),
      ctx.now(),
    );
    if (!display) throw new HttpError(400, 'invalid_pairing_code', 'That pairing code is not valid or has expired.');
    const token = randomToken(32);
    await run(
      ctx.db,
      "UPDATE display_devices SET token_hash = ?, status = 'active', pairing_code_hash = NULL, pairing_expires_at = NULL, last_seen_at = ? WHERE id = ?",
      sha256(token),
      ctx.now(),
      display.id,
    );
    setCookie(ctx, res, cookieNames(ctx).display, token, 400 * 24 * 3600);
    await audit(ctx, { id: null, role: 'display', ip: clientIp(req) }, 'display.paired', { type: 'display', id: display.id });
    res.json({ ok: true });
  });

  r.get('/display/current', async (req, res) => {
    const display = await displayFromCookie(ctx, req);
    if (!display) throw new HttpError(401, 'display_not_paired', 'This screen is not paired.');
    await ctx.limiter.enforce(`display:${display.id}`, 120, 60_000);
    const branch = (await one(ctx.db, 'SELECT name, active FROM branches WHERE id = ?', display.branch_id))!;
    if (!branch.active) throw new HttpError(403, 'branch_inactive', 'This location is not active.');
    if (ctx.now() - (display.last_seen_at ?? 0) > 60_000) await run(ctx.db, 'UPDATE display_devices SET last_seen_at = ? WHERE id = ?', ctx.now(), display.id);
    const { token, displayUntil } = await issueToken(ctx, display);
    const svg = await QRCode.toString(token, { type: 'svg', margin: 2, errorCorrectionLevel: 'M' });
    const settings = await getSettings(ctx);
    res.json({
      svg,
      refreshInMs: Math.max(0, displayUntil - ctx.now()),
      refreshSeconds: settings.qr_refresh_seconds,
      branchName: branch.name,
      orgName: settings.org_name,
      // Only a non-secret fingerprint so the screen can detect consumption of single-use codes.
      version: sha256(token).slice(0, 12),
    });
  });

  return r;
}
