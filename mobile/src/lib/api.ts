import Constants from 'expo-constants';
import { File } from 'expo-file-system';
import { Platform } from 'react-native';
import { deleteItem, getItem, setItem } from './storage';

/**
 * Server address. Set EXPO_PUBLIC_API_URL (e.g. https://attendance.example.com) for real use.
 * In development it defaults to the computer running Metro, on the Hadir server's port 3100.
 */
function resolveBaseUrl(): string {
  const fromEnv = process.env.EXPO_PUBLIC_API_URL;
  if (fromEnv) return fromEnv.replace(/\/$/, '');
  const host = Constants.expoConfig?.hostUri?.split(':')[0];
  return `http://${host ?? 'localhost'}:3100`;
}

export const BASE_URL = resolveBaseUrl();
const USER_AGENT = `HadirMobile/1.0 (${Platform.OS})`;

const SESSION_KEY = 'hadir.session';
const DEVICE_KEY = 'hadir.device';

let sessionToken: string | null = null;
let deviceToken: string | null = null;
// Public fingerprint of this phone's keystore key (never the key itself); sent so the server can
// tell which registered phone is talking. It proves nothing alone: attendance requests are signed.
let deviceKeyId: string | null = null;

export function setDeviceKeyId(id: string | null) {
  deviceKeyId = id;
}

export async function loadTokens(): Promise<boolean> {
  [sessionToken, deviceToken] = await Promise.all([getItem(SESSION_KEY), getItem(DEVICE_KEY)]);
  return !!sessionToken;
}

export async function saveTokens(session: string, device: string): Promise<void> {
  sessionToken = session;
  deviceToken = device;
  await Promise.all([setItem(SESSION_KEY, session), setItem(DEVICE_KEY, device)]);
}

/** Forgets the session but keeps the device credential, so this phone stays the same "device". */
export async function clearSession(): Promise<void> {
  sessionToken = null;
  await deleteItem(SESSION_KEY);
}

export class ApiError extends Error {
  status: number;
  code: string;
  extra: Record<string, any>;
  constructor(status: number, code: string, message?: string, extra: Record<string, any> = {}) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function headers(extra: Record<string, string> = {}): Record<string, string> {
  const h: Record<string, string> = { Accept: 'application/json', 'X-Hadir-Client': 'mobile', 'User-Agent': USER_AGENT, ...extra };
  if (sessionToken) h.Authorization = `Bearer ${sessionToken}`;
  if (deviceToken) h['X-Device-Token'] = deviceToken;
  if (deviceKeyId) h['X-Device-Id'] = deviceKeyId;
  return h;
}

function parse(status: number, text: string): any {
  let data: any = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = {};
  }
  if (status < 200 || status >= 300) {
    const e = data.error || {};
    throw new ApiError(status, e.code || 'server_error', e.message, e);
  }
  return data;
}

let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

// No request may spin forever: a stalled network turns into a "no connection" error the user can retry.
const REQUEST_TIMEOUT_MS = 20_000;
const UPLOAD_TIMEOUT_MS = 45_000;

export async function api<T = any>(method: 'GET' | 'POST', path: string, body?: unknown, extraHeaders?: Record<string, string>): Promise<T> {
  return send<T>(method, path, body !== undefined ? JSON.stringify(body) : undefined, extraHeaders);
}

/** POSTs an already-serialized JSON body (used when the exact bytes are signed). */
export function postText<T = any>(path: string, text: string, extraHeaders?: Record<string, string>): Promise<T> {
  return send<T>('POST', path, text, extraHeaders);
}

async function send<T>(method: 'GET' | 'POST', path: string, bodyText: string | undefined, extraHeaders?: Record<string, string>): Promise<T> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);
  let res: Response;
  let text: string;
  try {
    res = await fetch(BASE_URL + '/api' + path, {
      method,
      headers: headers(bodyText !== undefined ? { 'Content-Type': 'application/json', ...extraHeaders } : extraHeaders),
      body: bodyText,
      credentials: 'omit',
      signal: abort.signal,
    });
    text = await res.text();
  } catch {
    throw new ApiError(0, 'network');
  } finally {
    clearTimeout(timer);
  }
  try {
    return parse(res.status, text);
  } catch (e) {
    if (e instanceof ApiError && e.status === 401 && e.code === 'unauthenticated') onUnauthorized?.();
    throw e;
  }
}

export const get = <T = any>(path: string) => api<T>('GET', path);
export const post = <T = any>(path: string, body: unknown = {}, extraHeaders?: Record<string, string>) => api<T>('POST', path, body, extraHeaders);

/** Uploads the captured JPEG as the raw request body, bound to the scan session by its nonce. */
export async function uploadSelfie(scanSessionId: string, nonce: string, fileUri: string, extraHeaders: Record<string, string> = {}): Promise<any> {
  const file = new File(fileUri);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), UPLOAD_TIMEOUT_MS);
  let result;
  try {
    result = await file.upload(`${BASE_URL}/api/scan/${scanSessionId}/selfie`, {
      httpMethod: 'POST',
      headers: headers({ 'Content-Type': 'image/jpeg', 'X-Scan-Nonce': nonce, ...extraHeaders }),
      signal: abort.signal,
    });
  } catch {
    throw new ApiError(0, 'network');
  } finally {
    clearTimeout(timer);
  }
  return parse(result.status, result.body);
}

/** Rejects if the promise has not settled in time (used for camera and image steps). */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export function deleteFile(uri: string | null | undefined) {
  if (!uri) return;
  try {
    const f = new File(uri);
    if (f.exists) f.delete();
  } catch {
    /* temporary file already gone */
  }
}
