import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db/index.ts';
import { migrate } from '../src/db/migrate.ts';
import { createApp, SECURITY_HEADERS } from '../src/http/app.ts';

test('GET /api/health répond ok', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const res = await createApp({ db }).request('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
});

test('route API inconnue → 404 JSON', async () => {
  const res = await createApp({ db: openDb(':memory:') }).request('/api/nope');
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'not_found' });
});

test('en-têtes de sécurité sur les pages, l\'API et les erreurs ; no-referrer gardé sur les pages à secret', async () => {
  const app = createApp({ db: openDb(':memory:') });
  for (const path of ['/', '/app/main.js', '/api/nope', '/api/me']) {
    const res = await app.request(path);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) assert.equal(res.headers.get(name), value, `${name} sur ${path}`);
    assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin', path);
  }
  const secret = await app.request('/invitation/abc');
  assert.equal(secret.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(secret.headers.get('content-security-policy'), SECURITY_HEADERS['Content-Security-Policy']);
});

test('la page d\'accueil est servie', async () => {
  const res = await createApp({ db: openDb(':memory:') }).request('/');
  assert.equal(res.status, 200);
  assert.match(await res.text(), /<!doctype html>/);
});
