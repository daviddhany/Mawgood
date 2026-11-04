import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
// @ts-ignore plain JS dictionaries
import { ar } from '../public/js/locales/ar.js';
// @ts-ignore plain JS dictionaries
import { en } from '../public/js/locales/en.js';

const root = path.resolve(import.meta.dirname, '..');
const read = (dir: string) =>
  fs
    .readdirSync(path.join(root, dir), { recursive: true })
    .filter((f) => String(f).endsWith('.js') || String(f).endsWith('.ts'))
    .map((f) => fs.readFileSync(path.join(root, dir, String(f)), 'utf8'))
    .join('\n');

test('Arabic and English dictionaries have the same keys', () => {
  const missingAr = Object.keys(en).filter((k) => !(k in ar));
  const extraAr = Object.keys(ar).filter((k) => !(k in en));
  assert.deepEqual(missingAr, []);
  assert.deepEqual(extraAr, []);
});

test('placeholders match between languages', () => {
  const ph = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
  const bad = Object.keys(en).filter((k) => ph((en as any)[k]) !== ph((ar as any)[k]));
  assert.deepEqual(bad, []);
});

test('every static UI string key is translated', () => {
  const ui = read('public/js');
  const keys = new Set([...ui.matchAll(/\bt\('([a-z][A-Za-z0-9_.]+)'/g)].map((m) => m[1]));
  const missing = [...keys].filter((k) => k.includes('.') && !(k in en));
  assert.deepEqual(missing, []);
});

test('every server error code has a user-facing message', () => {
  const server = read('server');
  const codes = new Set([...server.matchAll(/HttpError\(\d{3}, '([a-z_]+)'/g)].map((m) => m[1]));
  const internal = new Set(['mfa_not_pending', 'mfa_already_enabled', 'selfie_integrity', 'gate_']);
  const missing = [...codes].filter((c) => !internal.has(c) && !(`error.${c}` in en));
  assert.deepEqual(missing, []);
});

test('dynamic key families are complete', () => {
  const families: Record<string, string[]> = {
    status: ['captured', 'approved', 'pending_review', 'exception', 'rejected', 'present', 'late', 'absent', 'incomplete', 'in_progress', 'not_arrived', 'holiday', 'off', 'upcoming', 'open', 'closed', 'missed_clock_out', 'active', 'deactivated', 'trusted', 'pending', 'revoked', 'high', 'medium', 'low'],
    flag: ['untrusted_device', 'other_branch', 'outside_schedule', 'location_outside', 'location_low_accuracy', 'location_unavailable', 'implausible_travel', 'recent_failed_scans', 'location_mocked'],
    request: ['missed_clock_out', 'forgot_scan', 'wrong_time', 'camera_problem', 'accessibility', 'device_replacement', 'other'],
    exception: ['camera_denied', 'camera_unavailable', 'capture_failed', 'accessibility', 'other', 'standing_exemption'],
    alert: ['account_locked', 'repeated_failed_scans', 'new_device', 'shared_device', 'implausible_travel', 'outside_geofence', 'repeated_failed_mfa'],
    'adjust.kind': ['set_clock_in', 'set_clock_out', 'add_shift', 'void_shift'],
    role: ['employee', 'admin', 'super_admin', 'reception'],
  };
  const missing: string[] = [];
  for (const [prefix, values] of Object.entries(families)) for (const v of values) if (!(`${prefix}.${v}` in en)) missing.push(`${prefix}.${v}`);
  for (const k of ['camera_denied', 'camera_unavailable', 'camera_in_use', 'camera_unsupported', 'capture_failed']) {
    for (const part of ['title', 'body']) if (!(`camera.${k}.${part}` in en)) missing.push(`camera.${k}.${part}`);
  }
  assert.deepEqual(missing, []);
});
