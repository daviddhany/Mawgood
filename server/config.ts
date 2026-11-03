import path from 'node:path';

export type Config = {
  env: 'development' | 'production' | 'test';
  host: string;
  port: number;
  appOrigin: string;
  secureCookies: boolean;
  trustProxy: string | boolean | number;
  dataDir: string;
  dbFile: string;
  selfieDir: string;
  qrSigningKey: Buffer;
  selfieKey: Buffer;
  fieldKey: Buffer;
  scryptN: number;
  tlsCertFile?: string;
  tlsKeyFile?: string;
  /** Development only: extra origins (e.g. Expo web on :8081) allowed to call the API cross-origin. */
  devCorsOrigins: string[];
};

export class ConfigError extends Error {}

function decodeKey(name: string, value: string | undefined, minBytes: number): Buffer {
  if (!value) throw new ConfigError(`${name} is required. Run "npm run gen-secrets" and put the output in .env`);
  const buf = Buffer.from(value, 'base64');
  if (buf.length < minBytes) throw new ConfigError(`${name} must be at least ${minBytes} bytes (base64-encoded)`);
  return buf.subarray(0, Math.max(minBytes, 32));
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const nodeEnv = (env.NODE_ENV === 'production' ? 'production' : env.NODE_ENV === 'test' ? 'test' : 'development') as Config['env'];
  const port = Number(env.PORT ?? 3000);
  const host = env.HOST ?? (nodeEnv === 'production' ? '0.0.0.0' : '127.0.0.1');
  const tls = Boolean(env.TLS_CERT_FILE && env.TLS_KEY_FILE);
  const appOrigin = (env.APP_ORIGIN ?? `${tls ? 'https' : 'http'}://localhost:${port}`).replace(/\/$/, '');
  if (nodeEnv === 'production' && !appOrigin.startsWith('https://')) {
    throw new ConfigError('APP_ORIGIN must use https:// in production (camera access and secure cookies require HTTPS)');
  }
  const dataDir = path.resolve(env.DATA_DIR ?? './data');
  const selfieKey = decodeKey('SELFIE_ENCRYPTION_KEY', env.SELFIE_ENCRYPTION_KEY, 32);
  const fieldKey = decodeKey('FIELD_ENCRYPTION_KEY', env.FIELD_ENCRYPTION_KEY, 32);
  const qrSigningKey = decodeKey('QR_SIGNING_KEY', env.QR_SIGNING_KEY, 32);
  if (selfieKey.equals(fieldKey) || selfieKey.equals(qrSigningKey) || fieldKey.equals(qrSigningKey)) {
    throw new ConfigError('QR_SIGNING_KEY, SELFIE_ENCRYPTION_KEY and FIELD_ENCRYPTION_KEY must all be different');
  }
  const devCorsOrigins = (env.DEV_CORS_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim().replace(/\/$/, ''))
    .filter(Boolean);
  if (devCorsOrigins.length && nodeEnv === 'production') {
    throw new ConfigError('DEV_CORS_ORIGINS is for development only and must not be set in production');
  }
  let trustProxy: Config['trustProxy'] = false;
  if (env.TRUST_PROXY) {
    trustProxy = /^\d+$/.test(env.TRUST_PROXY) ? Number(env.TRUST_PROXY) : env.TRUST_PROXY === 'true' ? true : env.TRUST_PROXY;
  }
  return {
    env: nodeEnv,
    host,
    port,
    appOrigin,
    secureCookies: appOrigin.startsWith('https://'),
    trustProxy,
    dataDir,
    dbFile: env.DB_FILE ? path.resolve(env.DB_FILE) : path.join(dataDir, 'hadir.db'),
    selfieDir: env.SELFIE_DIR ? path.resolve(env.SELFIE_DIR) : path.join(dataDir, 'selfies'),
    qrSigningKey,
    selfieKey,
    fieldKey,
    scryptN: Number(env.SCRYPT_N ?? 131072),
    tlsCertFile: env.TLS_CERT_FILE,
    tlsKeyFile: env.TLS_KEY_FILE,
    devCorsOrigins,
  };
}
