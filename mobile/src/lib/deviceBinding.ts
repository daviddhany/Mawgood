/**
 * Cryptographic device binding (client side). The phone's ECDSA P-256 private key lives in the
 * Android Keystore / iOS Secure Enclave via the local `hadir-device-key` native module; this file
 * only ever sees the public key and signatures.
 *
 * Every attendance request (scan start, selfie, photo exception) is signed over:
 *   HADIR-DEVICE-SIG-V1 \n METHOD \n /api/path \n employeeId \n deviceId \n challenge \n timestamp \n sha256(body)
 * The server rebuilds the same string from the real request, so any change to the body, path or
 * method, a reused challenge or another phone's key is rejected.
 */
import Constants from 'expo-constants';
import * as Crypto from 'expo-crypto';
import { File } from 'expo-file-system';
import { Platform } from 'react-native';
import * as DeviceKey from '../../modules/hadir-device-key';
import { ApiError, get, post, postText, setDeviceKeyId } from './api';

export type DeviceState = 'unregistered' | 'approved' | 'other_device' | 'pending' | 'rejected' | 'revoked' | 'no_active_device';
export type DeviceStatus = {
  binding: 'off' | 'optional' | 'required';
  state: DeviceState;
  rejectionReason: string | null;
  pendingRequest: { createdAt: number; forThisDevice: boolean } | null;
  /** false in Expo Go / web: no native keystore module, so this app can't sign. */
  available: boolean;
};
type User = { id: string; role: string };

const SIG_VERSION = 'HADIR-DEVICE-SIG-V1';
const P256_SPKI_PREFIX = hexToBytes('3059301306072a8648ce3d020106082a8648ce3d030107034200');

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function bytesToB64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}
async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, bytes as Uint8Array<ArrayBuffer>));
}
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

let identity: { publicKey: string; deviceId: string; hardwareBacked: boolean } | null = null;
let lastBinding: DeviceStatus['binding'] | null = null;

async function fromInfo(info: DeviceKey.DeviceKeyInfo) {
  let spki = b64ToBytes(info.publicKey);
  if (spki.length === 65) {
    // iOS: bare X9.63 point -> SPKI, the same form Android and the server use.
    const full = new Uint8Array(P256_SPKI_PREFIX.length + 65);
    full.set(P256_SPKI_PREFIX);
    full.set(spki, P256_SPKI_PREFIX.length);
    spki = full;
  }
  const deviceId = bytesToB64(await sha256(spki)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  identity = { publicKey: bytesToB64(spki), deviceId, hardwareBacked: info.hardwareBacked };
  setDeviceKeyId(deviceId);
  return identity;
}

/** The phone's key identity, creating the key pair in the keystore on first use. */
async function ensureIdentity() {
  if (identity) return identity;
  try {
    return await fromInfo(await DeviceKey.generateDeviceKeyPair());
  } catch (e: any) {
    throw new ApiError(0, e?.code === 'device_key_unavailable' ? 'device_key_unavailable' : 'device_key_failed');
  }
}

/** At app start: load an existing key (no creation) so X-Device-Id goes out with sign-in. */
export async function loadDeviceIdentity(): Promise<void> {
  if (!DeviceKey.isDeviceKeyAvailable() || identity) return;
  try {
    const info = await DeviceKey.getDevicePublicKey();
    if (info) await fromInfo(info);
  } catch {
    /* no key yet */
  }
}

async function signHeaders(method: string, path: string, body: Uint8Array, challenge: string, user: User) {
  const id = await ensureIdentity();
  const timestamp = Date.now();
  const message = [SIG_VERSION, method, `/api${path}`, user.id, id.deviceId, challenge, String(timestamp), toHex(await sha256(body))].join('\n');
  let signature: string;
  try {
    signature = await DeviceKey.signChallenge(message);
  } catch {
    throw new ApiError(0, 'device_key_failed');
  }
  return { 'X-Device-Id': id.deviceId, 'X-Device-Challenge': challenge, 'X-Device-Timestamp': String(timestamp), 'X-Device-Signature': signature };
}

const utf8 = (s: string) => new TextEncoder().encode(s);

async function signedJson<T>(path: string, body: unknown, challenge: string, user: User): Promise<T> {
  const text = JSON.stringify(body);
  return postText<T>(path, text, await signHeaders('POST', path, utf8(text), challenge, user));
}

function metadata() {
  const c = (Platform.constants ?? {}) as Record<string, unknown>;
  const model = [c.Brand, c.Model].filter((x) => typeof x === 'string' && x).join(' ') || (Platform.OS === 'ios' ? 'iPhone' : null);
  return {
    platform: Platform.OS === 'ios' ? 'ios' : 'android',
    deviceModel: model,
    osVersion: String(Platform.Version ?? ''),
    appVersion: Constants.expoConfig?.version ?? null,
    hardwareBacked: identity?.hardwareBacked ?? false,
  };
}

async function challenge(purpose: 'request' | 'register' | 'replace'): Promise<string> {
  return (await post<{ challenge: string }>('/devices/challenge', { purpose })).challenge;
}

/**
 * Where this phone stands, registering it automatically if the employee has never registered a
 * phone (Scenario A: no Admin approval for the first device).
 */
export async function ensureDevice(user: User): Promise<DeviceStatus> {
  const available = DeviceKey.isDeviceKeyAvailable();
  if (user.role !== 'employee') return { binding: 'off', state: 'approved', rejectionReason: null, pendingRequest: null, available };
  if (available) await ensureIdentity();
  let s = await get<Omit<DeviceStatus, 'available'>>('/devices/me');
  if (available && s.binding !== 'off' && s.state === 'unregistered') {
    const id = await ensureIdentity();
    try {
      await signedJson('/devices/register-first', { ...metadata(), publicKey: id.publicKey }, await challenge('register'), user);
    } catch {
      /* another phone won the race, or the account is locked: the status below says which */
    }
    s = await get('/devices/me');
  }
  lastBinding = s.binding;
  return { ...s, available };
}

export async function requestReplacement(user: User, reason: string): Promise<void> {
  const id = await ensureIdentity();
  await signedJson('/devices/replacement-request', { ...metadata(), publicKey: id.publicKey, reason }, await challenge('replace'), user);
}

async function bindingApplies(user: User): Promise<boolean> {
  if (user.role !== 'employee') return false;
  if (lastBinding === null) lastBinding = (await get<{ binding: DeviceStatus['binding'] }>('/devices/me')).binding;
  if (lastBinding === 'off') return false;
  if (!DeviceKey.isDeviceKeyAvailable()) {
    if (lastBinding === 'optional') return false;
    throw new ApiError(0, 'device_key_unavailable');
  }
  return true;
}

/** POST for attendance endpoints: signed by this phone's key whenever device binding applies. */
export async function attendancePost<T>(path: string, body: unknown, user: User, extraHeaders: Record<string, string> = {}, nextChallenge?: string | null): Promise<T> {
  if (!(await bindingApplies(user))) return post<T>(path, body, extraHeaders);
  const text = JSON.stringify(body);
  const ch = nextChallenge ?? (await challenge('request'));
  return postText<T>(path, text, { ...extraHeaders, ...(await signHeaders('POST', path, utf8(text), ch, user)) });
}

/** Signature headers for the raw selfie upload (hash of the exact JPEG bytes). */
export async function selfieSignature(scanSessionId: string, fileUri: string, user: User, nextChallenge?: string | null): Promise<Record<string, string>> {
  if (!(await bindingApplies(user))) return {};
  const bytes = await new File(fileUri).bytes();
  const ch = nextChallenge ?? (await challenge('request'));
  return signHeaders('POST', `/scan/${scanSessionId}/selfie`, bytes, ch, user);
}
