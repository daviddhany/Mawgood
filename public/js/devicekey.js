// Cryptographic device binding in the browser: a WebCrypto ECDSA P-256 key pair generated as
// non-extractable and kept in IndexedDB. Script can ask the browser to sign with it but can never
// read the private key out. Same signature scheme as the mobile app (see server/devicekeys.ts).
// Clearing this site's data deletes the key; the browser then counts as a new device.
import { api, ApiError, post } from './api.js';

const SIG_VERSION = 'HADIR-DEVICE-SIG-V1';
const DB_NAME = 'hadir-device';
const STORE = 'keys';
const KEY_NAME = 'device-key-v1';

let identity = null;
let lastBinding = null;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idb(mode, fn) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const req = fn(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(req.result);
        tx.onerror = () => reject(tx.error);
      }),
  );
}

const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const b64url = (bytes) => b64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const hex = (bytes) => Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, '0')).join('');
const sha256 = (data) => crypto.subtle.digest('SHA-256', data);

async function ensureIdentity() {
  if (identity) return identity;
  if (!window.crypto?.subtle || !window.indexedDB) throw new ApiError(0, 'device_key_unavailable');
  try {
    let pair = await idb('readonly', (s) => s.get(KEY_NAME));
    if (!pair) {
      pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
      await idb('readwrite', (s) => s.put(pair, KEY_NAME));
    }
    const spki = await crypto.subtle.exportKey('spki', pair.publicKey);
    identity = { pair, publicKey: b64(spki), deviceId: b64url(await sha256(spki)) };
    return identity;
  } catch {
    throw new ApiError(0, 'device_key_failed');
  }
}

async function signHeaders(method, path, bodyBytes, challenge, user) {
  const id = await ensureIdentity();
  const timestamp = Date.now();
  const message = [SIG_VERSION, method, `/api${path}`, user.id, id.deviceId, challenge, String(timestamp), hex(await sha256(bodyBytes))].join('\n');
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, id.pair.privateKey, new TextEncoder().encode(message));
  return { 'X-Device-Id': id.deviceId, 'X-Device-Challenge': challenge, 'X-Device-Timestamp': String(timestamp), 'X-Device-Signature': b64(sig) };
}

async function signedJson(path, body, challenge, user, extraHeaders = {}) {
  const text = JSON.stringify(body);
  const headers = { ...extraHeaders, ...(await signHeaders('POST', path, new TextEncoder().encode(text), challenge, user)) };
  return api('POST', path, undefined, { raw: text, contentType: 'application/json', headers });
}

const challenge = async (purpose) => (await post('/devices/challenge', { purpose }, { headers: identity ? { 'X-Device-Id': identity.deviceId } : {} })).challenge;

function metadata() {
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'macOS' : 'Other';
  return { platform: 'web', deviceModel: `${browser} on ${os}`, osVersion: null, appVersion: 'web', hardwareBacked: false };
}

/** This browser's standing, registering it automatically if the employee never registered a device. */
export async function ensureDevice(user) {
  if (user.role !== 'employee') return { binding: 'off', state: 'approved' };
  let id = null;
  try {
    id = await ensureIdentity();
  } catch {
    /* no WebCrypto/IndexedDB: reported below */
  }
  const status = () => api('GET', '/devices/me', undefined, { headers: id ? { 'X-Device-Id': id.deviceId } : {} });
  let s = await status();
  if (id && s.binding !== 'off' && s.state === 'unregistered') {
    try {
      await signedJson('/devices/register-first', { ...metadata(), publicKey: id.publicKey }, await challenge('register'), user);
    } catch {
      /* lost a race or blocked: the status says which */
    }
    s = await status();
  }
  lastBinding = s.binding;
  return { ...s, available: !!id };
}

export async function requestReplacement(user, reason) {
  const id = await ensureIdentity();
  return signedJson('/devices/replacement-request', { ...metadata(), publicKey: id.publicKey, reason }, await challenge('replace'), user);
}

async function applies(user) {
  if (user.role !== 'employee') return false;
  if (lastBinding === null) await ensureDevice(user);
  return lastBinding !== 'off' && !(lastBinding === 'optional' && !identity);
}

/** POST to an attendance endpoint, signed by this browser's key whenever device binding applies. */
export async function attendancePost(path, body, user, extraHeaders = {}, nextChallenge = null) {
  if (!(await applies(user))) return post(path, body, { headers: extraHeaders });
  return signedJson(path, body, nextChallenge || (await challenge('request')), user, extraHeaders);
}

/** Signed raw selfie upload. */
export async function attendanceUpload(path, blob, user, extraHeaders = {}, nextChallenge = null) {
  let headers = extraHeaders;
  if (await applies(user)) {
    const bytes = await blob.arrayBuffer();
    headers = { ...extraHeaders, ...(await signHeaders('POST', path, bytes, nextChallenge || (await challenge('request')), user)) };
  }
  return api('POST', path, undefined, { raw: blob, contentType: 'image/jpeg', headers });
}
