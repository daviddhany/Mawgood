import { audit, SYSTEM } from './audit.ts';
import type { Ctx } from './context.ts';
import { HttpError } from './context.ts';
import { decrypt, encrypt, newId, sha256 } from './crypto.ts';
import { all, one, run } from './db.ts';
import { getSettings } from './settings.ts';

export const MAX_SELFIE_BYTES = 1_500_000;
const MIN_SELFIE_BYTES = 2_000;

export type JpegInfo = { width: number; height: number; stripped: Buffer };

/**
 * Validates a JPEG produced by the in-app camera (canvas.toBlob) and removes metadata segments
 * (EXIF/GPS in APP1, comments, etc.). We do not decode pixels or analyse faces.
 */
export function inspectJpeg(buf: Buffer): JpegInfo {
  const bad = () => new HttpError(400, 'selfie_invalid', 'The photo could not be read. Please take it again.');
  if (buf.length < MIN_SELFIE_BYTES || buf.length > MAX_SELFIE_BYTES) throw bad();
  if (buf[0] !== 0xff || buf[1] !== 0xd8) throw bad();
  const keep: Buffer[] = [buf.subarray(0, 2)];
  let i = 2;
  let width = 0;
  let height = 0;
  while (i < buf.length) {
    if (buf[i] !== 0xff) throw bad();
    const marker = buf[i + 1];
    if (marker === 0xd9) break;
    if (marker === 0xda) {
      // Start of scan: the rest is entropy-coded image data up to EOI.
      keep.push(buf.subarray(i));
      i = buf.length;
      break;
    }
    if (i + 4 > buf.length) throw bad();
    const len = buf.readUInt16BE(i + 2);
    if (len < 2 || i + 2 + len > buf.length) throw bad();
    const seg = buf.subarray(i, i + 2 + len);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      height = buf.readUInt16BE(i + 5);
      width = buf.readUInt16BE(i + 7);
    }
    const isMetadata = (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe;
    if (!isMetadata) keep.push(seg);
    i += 2 + len;
  }
  if (!width || !height) throw bad();
  if (width < 160 || height < 160 || width > 4096 || height > 4096) throw bad();
  const out = Buffer.concat(keep);
  if (out[out.length - 2] !== 0xff || out[out.length - 1] !== 0xd9) throw bad();
  return { width, height, stripped: out };
}

/** Encrypts with AES-256-GCM; the selfie id is bound as associated data so files cannot be swapped. */
export async function writeSelfieFile(ctx: Ctx, selfieId: string, storageKey: string, jpeg: Buffer): Promise<void> {
  await ctx.files.put(storageKey, encrypt(ctx.config.selfieKey, jpeg, `selfie:${selfieId}`));
}

export async function readSelfie(ctx: Ctx, selfieId: string): Promise<Buffer> {
  const row = await one(ctx.db, 'SELECT * FROM selfies WHERE id = ?', selfieId);
  if (!row || row.deleted_at) throw new HttpError(404, 'selfie_unavailable', 'This photo is no longer available.');
  const blob = await ctx.files.get(row.storage_key);
  if (!blob) throw new HttpError(404, 'selfie_unavailable', 'This photo is no longer available.');
  const jpeg = decrypt(ctx.config.selfieKey, blob, `selfie:${selfieId}`);
  if (sha256(jpeg) !== row.sha256) throw new HttpError(500, 'selfie_integrity', 'Photo integrity check failed.');
  return jpeg;
}

export async function removeSelfieFile(ctx: Ctx, storageKey: string): Promise<void> {
  await ctx.files.del(storageKey);
}

export function prepareSelfie(jpeg: Buffer) {
  const info = inspectJpeg(jpeg);
  return { id: newId(), storageKey: newId(), ...info, sha256: sha256(info.stripped) };
}

/** Deletes selfie images older than the retention period, except those on legal hold. */
export async function runRetention(ctx: Ctx): Promise<{ deleted: number }> {
  const days = (await getSettings(ctx)).selfie_retention_days;
  const cutoff = ctx.now() - days * 86400_000;
  const due = await all(ctx.db, 'SELECT id, storage_key FROM selfies WHERE deleted_at IS NULL AND legal_hold = 0 AND created_at < ?', cutoff);
  for (const s of due) {
    await removeSelfieFile(ctx, s.storage_key);
    await run(ctx.db, "UPDATE selfies SET deleted_at = ?, deleted_reason = 'retention_expired' WHERE id = ?", ctx.now(), s.id);
  }
  if (due.length) await audit(ctx, SYSTEM, 'selfie.retention_deleted', { type: 'selfie', id: null }, { count: due.length, retentionDays: days });
  return { deleted: due.length };
}
