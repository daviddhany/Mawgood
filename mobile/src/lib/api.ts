import Constants from 'expo-constants';
import { File } from 'expo-file-system';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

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

// Tokens live in the OS keychain/keystore, readable only while the device is unlocked.
const STORE_OPTS = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const SESSION_KEY = 'hadir.session';
const DEVICE_KEY = 'hadir.device';

let sessionToken: string | null = null;
let deviceToken: string | null = null;

export async function loadTokens(): Promise<boolean> {
  [sessionToken, deviceToken] = await Promise.all([SecureStore.getItemAsync(SESSION_KEY, STORE_OPTS), SecureStore.getItemAsync(DEVICE_KEY, STORE_OPTS)]);
  return !!sessionToken;
}

export async function saveTokens(session: string, device: string): Promise<void> {
  sessionToken = session;
  deviceToken = device;
  await Promise.all([SecureStore.setItemAsync(SESSION_KEY, session, STORE_OPTS), SecureStore.setItemAsync(DEVICE_KEY, device, STORE_OPTS)]);
}

/** Forgets the session but keeps the device credential, so this phone stays the same "device". */
export async function clearSession(): Promise<void> {
  sessionToken = null;
  await SecureStore.deleteItemAsync(SESSION_KEY, STORE_OPTS);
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

export async function api<T = any>(method: 'GET' | 'POST', path: string, body?: unknown, extraHeaders?: Record<string, string>): Promise<T> {
  let res: Response;
  try {
    res = await fetch(BASE_URL + '/api' + path, {
      method,
      headers: headers(body !== undefined ? { 'Content-Type': 'application/json', ...extraHeaders } : extraHeaders),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'omit',
    });
  } catch {
    throw new ApiError(0, 'network');
  }
  try {
    return parse(res.status, await res.text());
  } catch (e) {
    if (e instanceof ApiError && e.status === 401 && e.code === 'unauthenticated') onUnauthorized?.();
    throw e;
  }
}

export const get = <T = any>(path: string) => api<T>('GET', path);
export const post = <T = any>(path: string, body: unknown = {}, extraHeaders?: Record<string, string>) => api<T>('POST', path, body, extraHeaders);

/** Uploads the captured JPEG as the raw request body, bound to the scan session by its nonce. */
export async function uploadSelfie(scanSessionId: string, nonce: string, fileUri: string): Promise<any> {
  const file = new File(fileUri);
  let result;
  try {
    result = await file.upload(`${BASE_URL}/api/scan/${scanSessionId}/selfie`, {
      httpMethod: 'POST',
      headers: headers({ 'Content-Type': 'image/jpeg', 'X-Scan-Nonce': nonce }),
    });
  } catch {
    throw new ApiError(0, 'network');
  }
  return parse(result.status, result.body);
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
