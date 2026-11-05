import fs from 'node:fs/promises';
import path from 'node:path';
import type { Config } from './config.ts';

/** Storage for already-encrypted selfie files. Keys are random UUIDs; contents are AES-GCM ciphertext. */
export interface FileStore {
  put(key: string, data: Buffer): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  del(key: string): Promise<void>;
}

const KEY_RE = /^[a-f0-9-]{36}$/;

function checkKey(key: string): void {
  if (!KEY_RE.test(key)) throw new Error('bad storage key');
}

/** Local folder (development and tests). */
export function folderStore(dir: string): FileStore {
  const file = (key: string) => {
    checkKey(key);
    return path.join(dir, key.slice(0, 2), `${key}.bin`);
  };
  return {
    async put(key, data) {
      await fs.mkdir(path.dirname(file(key)), { recursive: true, mode: 0o700 });
      await fs.writeFile(file(key), data, { mode: 0o600, flag: 'wx' });
    },
    async get(key) {
      try {
        return await fs.readFile(file(key));
      } catch (e: any) {
        if (e?.code === 'ENOENT') return null;
        throw e;
      }
    },
    async del(key) {
      await fs.rm(file(key), { force: true });
    },
  };
}

/**
 * Private Vercel Blob store: every read needs the project's credentials, and files are only ever
 * delivered through Hadir's authorised photo endpoint, never by URL.
 */
export function vercelBlobStore(): FileStore {
  const pathname = (key: string) => {
    checkKey(key);
    return `selfies/${key}.bin`;
  };
  return {
    async put(key, data) {
      const { put } = await import('@vercel/blob');
      await put(pathname(key), data, { access: 'private', contentType: 'application/octet-stream', addRandomSuffix: false, allowOverwrite: false });
    },
    async get(key) {
      const { get } = await import('@vercel/blob');
      const result = await get(pathname(key), { access: 'private', useCache: false });
      if (!result || result.statusCode !== 200 || !result.stream) return null;
      return Buffer.from(await new Response(result.stream).arrayBuffer());
    },
    async del(key) {
      const { del } = await import('@vercel/blob');
      await del(pathname(key));
    },
  };
}

export function createStorage(config: Config): FileStore {
  return config.selfieStorage === 'blob' ? vercelBlobStore() : folderStore(config.selfieDir);
}
