import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, test } from 'node:test';
import { ConfigError, loadConfig } from '../server/config.ts';
import { setup, type Harness } from './helpers.ts';

const key = () => crypto.randomBytes(32).toString('base64');
const keys = { QR_SIGNING_KEY: key(), SELFIE_ENCRYPTION_KEY: key(), FIELD_ENCRYPTION_KEY: key() };

let h: Harness;
before(async () => {
  h = await setup();
});
after(() => h.close());

test('DEV_CORS_ORIGINS is refused in production', () => {
  assert.throws(() => loadConfig({ ...keys, NODE_ENV: 'production', APP_ORIGIN: 'https://a.example', DEV_CORS_ORIGINS: 'http://localhost:8081' }), ConfigError);
  assert.deepEqual(loadConfig({ ...keys, NODE_ENV: 'development', DEV_CORS_ORIGINS: 'http://localhost:8081/' }).devCorsOrigins, ['http://localhost:8081']);
});

test('unlisted origins get no CORS headers and cannot post', async () => {
  const pre = await fetch(h.base + '/api/auth/login', { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
  assert.equal(pre.headers.get('access-control-allow-origin'), null);
  const r = await fetch(h.base + '/api/auth/login', { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 403);
});

test('a listed development origin is allowed, without credentials', async () => {
  h.ctx.config.devCorsOrigins = ['http://localhost:8081'];
  const pre = await fetch(h.base + '/api/me', { method: 'OPTIONS', headers: { origin: 'http://localhost:8081', 'access-control-request-method': 'GET' } });
  h.ctx.config.devCorsOrigins = [];
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), 'http://localhost:8081');
  assert.equal(pre.headers.get('access-control-allow-credentials'), null);
});
