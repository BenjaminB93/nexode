// Notifications : règles (domaine), tâche horaire (use case), historique, abonnements par appareil (API).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Db } from '../src/db/index.ts';
import {
  type NotifPayload, isDue, isPushEndpoint, isPushKeys, isWeekDue, localHour, notificationFor, payloadOf, weekEntries, weekNotification, weekRange,
} from '../src/domain/notifications.ts';
import { createApp } from '../src/http/app.ts';
import { tokenHash } from '../src/infra/secrets.ts';
import { upsertPushSubscription } from '../src/infra/repos.ts';
import type { Push, PushResult } from '../src/ports.ts';
import { eraseAccount } from '../src/usecases/account.ts';
import { openSession } from '../src/usecases/auth.ts';
import { sendDueNotifications } from '../src/usecases/notify.ts';
import { addUser } from './helpers/auth.ts';
import { FakeCatalog, epId, seedShow, testDb } from './helpers/fake-catalog.ts';

// Clés de navigateur de forme valide (point P-256 non compressé, secret de 16 octets).
const P256DH = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString('base64url');
const AUTH = Buffer.alloc(16, 9).toString('base64url');
const FCM = (id: string) => `https://fcm.googleapis.com/fcm/send/${id}`;

// ---------- domaine ----------

test('notificationFor : une par série, épisodes triés, cible = premier épisode', () => {
  const show = { id: 7, name: 'Severance' };
  const one = notificationFor(show, [{ id: 71, season: 2, number: 5, title: 'Le retour' }]);
  assert.deepEqual(one, {
    title: 'Severance', body: 'Nouvel épisode : S2E5 · Le retour',
    data: { open: { show: 7, name: 'Severance', season: 2, number: 5, ep: 71 } },
  });
  assert.equal(notificationFor(show, [{ id: 71, season: 2, number: 5, title: null }]).body, 'Nouvel épisode : S2E5');
  const many = notificationFor(show, [
    { id: 74, season: 2, number: 8, title: 'D' }, { id: 71, season: 2, number: 5, title: 'A' }, { id: 72, season: 2, number: 6, title: 'B' },
  ]);
  assert.equal(many.body, '3 nouveaux épisodes : S2E5 à S2E8');
  assert.equal(many.data.open?.ep, 71);
  assert.throws(() => notificationFor(show, []));
});

test('notificationFor : « Reprise » au premier épisode d\'une saison ≥ 2, jamais en saison 1', () => {
  const show = { id: 7, name: 'Severance' };
  assert.equal(notificationFor(show, [{ id: 1, season: 2, number: 1, title: 'Hello' }]).body, 'Reprise : S2E1 · Hello');
  assert.equal(notificationFor(show, [{ id: 1, season: 3, number: 1, title: null }, { id: 2, season: 3, number: 2, title: null }]).body,
    'Reprise, 2 nouveaux épisodes : S3E1 à S3E2');
  assert.equal(notificationFor(show, [{ id: 1, season: 1, number: 1, title: null }]).body, 'Nouvel épisode : S1E1');
});

test('notificationFor : « Fin de saison » si un des épisodes du jour est la fin (TMDB), cumulable avec « Reprise »', () => {
  const show = { id: 7, name: 'Les Anneaux de pouvoir' };
  assert.equal(notificationFor(show, [{ id: 7, season: 3, number: 7, title: null }, { id: 8, season: 3, number: 8, title: null, finale: true }]).body,
    'Fin de saison, 2 nouveaux épisodes : S3E7 à S3E8');
  assert.equal(notificationFor(show, [{ id: 8, season: 3, number: 8, title: 'Fin', finale: true }]).body, 'Fin de saison : S3E8 · Fin');
  assert.equal(notificationFor(show, [{ id: 1, season: 4, number: 1, title: null, finale: true }]).body, 'Reprise et fin de saison : S4E1');
});

test('weekRange / isWeekDue : les 7 jours suivants ; le jour choisi, heure passée', () => {
  assert.deepEqual(weekRange('2026-11-22'), { from: '2026-11-23', to: '2026-11-29' });
  assert.deepEqual(weekRange('2026-12-27'), { from: '2026-12-28', to: '2027-01-03' });
  assert.equal(isWeekDue('2026-11-22', 9, 0, 9), true);    // dimanche 9 h
  assert.equal(isWeekDue('2026-11-22', 8, 0, 9), false);
  assert.equal(isWeekDue('2026-11-23', 10, 0, 9), false);  // lundi
  assert.equal(isWeekDue('2026-11-25', 20, 3, 18), true);  // mercredi
});

test('weekEntries : une entrée par série, premier jour, reprise et fin de saison, ordre de sortie', () => {
  const e = (showId: number, name: string, season: number, number: number, airDate: string, finale = false) =>
    ({ showId, name, season, number, airDate, finale });
  assert.deepEqual(weekEntries([
    e(2, 'Andor', 2, 1, '2026-11-26'), e(2, 'Andor', 2, 2, '2026-11-26'), e(2, 'Andor', 2, 3, '2026-11-27'),
    e(1, 'The Bear', 3, 9, '2026-11-24'), e(1, 'The Bear', 3, 10, '2026-11-28', true),
    e(3, 'Abbott', 1, 4, '2026-11-24'),
  ]), [
    { show: 3, name: 'Abbott', day: '2026-11-24', count: 1, premiere: false, finale: false },
    { show: 1, name: 'The Bear', day: '2026-11-24', count: 2, premiere: false, finale: true },
    { show: 2, name: 'Andor', day: '2026-11-26', count: 3, premiere: true, finale: false },
  ]);
});

test('weekNotification : « Cette semaine », jours abrégés, mentions, « et N autres » au-delà de 5', () => {
  const w = (show: number, name: string, day: string, premiere = false, finale = false) => ({ show, name, day, count: 1, premiere, finale });
  const one = weekNotification([w(2, 'Andor', '2026-11-26', true)]);
  assert.deepEqual([one.title, one.body], ['Cette semaine', 'Andor (jeu., reprise)']);
  assert.equal(weekNotification([w(1, 'The Bear', '2026-11-24', false, true), w(2, 'Andor', '2026-11-26')]).body,
    'The Bear (mar., fin de saison) et Andor (jeu.)');
  const six = ['A', 'B', 'C', 'D', 'E', 'F'].map((n, i) => w(i + 1, n, '2026-11-23'));
  const many = weekNotification(six);
  assert.equal(many.body, 'A (lun.), B (lun.), C (lun.), D (lun.) et 2 autres');
  assert.equal(many.data.entries?.length, 6);
  assert.equal(weekNotification(six.slice(0, 5)).body, 'A (lun.), B (lun.), C (lun.), D (lun.) et E (lun.)');
  assert.throws(() => weekNotification([]));
});

test('payloadOf : sorties → fiche de l\'épisode ; résumé → « À venir »', () => {
  const open = { show: 7, name: 'S', season: 2, number: 1, ep: 71 };
  assert.deepEqual(payloadOf({ id: 3, kind: 'episodes', showId: 7, title: 'S', body: 'b', data: { open } }),
    { id: 3, title: 'S', body: 'b', tag: 'show-7', open });
  assert.deepEqual(payloadOf({ id: 4, kind: 'week', showId: null, title: 'Cette semaine', body: 'b', data: { entries: [] } }),
    { id: 4, title: 'Cette semaine', body: 'b', tag: 'week', open: { upcoming: true } });
});

test('isPushEndpoint : services push des navigateurs seulement, en https', () => {
  for (const ok of [FCM('a'), 'https://web.push.apple.com/QAbc', 'https://updates.push.services.mozilla.com/wpush/v2/x',
    'https://wns2-par02p.notify.windows.com/w/?token=x']) assert.equal(isPushEndpoint(ok), true, ok);
  for (const bad of ['http://fcm.googleapis.com/fcm/send/a', 'https://192.168.1.1/x', 'https://localhost/x', 'https://evilgoogleapis.com/x',
    'https://googleapis.com.evil.fr/x', 'https://fcm.googleapis.com:8443/x', 'https://u:p@fcm.googleapis.com/x', 'pas une url', ''])
    assert.equal(isPushEndpoint(bad), false, bad);
});

test('isPushKeys : p256dh = 65 octets commençant par 4, auth = 16 octets, base64url', () => {
  assert.equal(isPushKeys(P256DH, AUTH), true);
  assert.equal(isPushKeys(Buffer.alloc(65, 7).toString('base64url'), AUTH), false);
  assert.equal(isPushKeys(P256DH, Buffer.alloc(12).toString('base64url')), false);
  assert.equal(isPushKeys(`${P256DH}=`, AUTH), false);
  assert.equal(isPushKeys('', ''), false);
});

test('heure locale et échéance : heure passée = due (rattrapage dans la journée)', () => {
  assert.equal(localHour(new Date('2026-11-13T08:00:00Z'), 'Europe/Paris'), 9);    // hiver : UTC+1
  assert.equal(localHour(new Date('2026-07-13T07:00:00Z'), 'Europe/Paris'), 9);    // été : UTC+2
  assert.equal(localHour(new Date('2026-11-13T23:30:00Z'), 'Europe/Paris'), 0);
  assert.equal(isDue(8, 9), false);
  assert.equal(isDue(9, 9), true);
  assert.equal(isDue(15, 9), true);
});

// ---------- tâche horaire ----------

class FakePush implements Push {
  publicKey = 'cle-publique';
  sent: { endpoint: string; id: number | null; title: string; body: string; ep: number | undefined; upcoming: boolean }[] = [];
  results = new Map<string, PushResult>();
  async send(sub: { endpoint: string }, payload: NotifPayload): Promise<PushResult> {
    const r = this.results.get(sub.endpoint) ?? 'sent';
    const open = payload.open;
    if (r === 'sent') this.sent.push({
      endpoint: sub.endpoint, id: payload.id, title: payload.title, body: payload.body,
      ep: open && 'ep' in open ? open.ep : undefined, upcoming: !!open && 'upcoming' in open,
    });
    return r;
  }
}

function device(db: Db, userId: number, endpoint: string, now = '2026-11-13T06:00:00.000Z'): string {
  const token = openSession({ db, now: new Date(now) }, userId);
  upsertPushSubscription(db, { endpoint, userId, sessionHash: tokenHash(token), p256dh: P256DH, auth: AUTH, nowIso: now });
  return token;
}

const follow = (db: Db, userId: number, showId: number, state = 'followed', addedAt = '2026-11-01T00:00:00.000Z') =>
  db.prepare('INSERT INTO user_shows (user_id, show_id, state, added_at) VALUES (?, ?, ?, ?)').run(userId, showId, state, addedAt);
const watch = (db: Db, userId: number, episodeId: number, at = '2026-11-12T20:00:00.000Z') =>
  db.prepare('INSERT INTO watched (user_id, episode_id, watched_at) VALUES (?, ?, ?)').run(userId, episodeId, at);
const subCount = (db: Db) => (db.prepare('SELECT count(*) AS n FROM push_subscriptions').get() as { n: number }).n;
const history = (db: Db, userId: number) => db.prepare(`SELECT kind, day, show_id AS showId, title, body, pushed_at IS NOT NULL AS pushed
  FROM notifications WHERE user_id = ? ORDER BY id`).all(userId).map((r) => ({ ...r }));

// 13/11 (vendredi) : jour de sortie. Heure de Paris = UTC+1. Résumé hebdo coupé : testé à part.
function scene(push: FakePush | undefined = new FakePush()) {
  const db = testDb();
  const ben = addUser(db, 'ben');
  db.prepare('UPDATE users SET week_on = 0 WHERE id = ?').run(ben);
  seedShow(db, { id: 1, name: 'Severance', seasons: [['2026-10-01'], ['2026-11-13', '2026-11-13', '2026-11-20']] });
  seedShow(db, { id: 2, name: 'Andor', seasons: [['2026-11-12', '2026-11-13']] });
  follow(db, ben, 1);
  follow(db, ben, 2);
  watch(db, ben, epId(1, 1, 1));
  const run = (iso: string) => sendDueNotifications({ db, push, now: () => new Date(iso) });
  return { db, push: push as FakePush, ben, run };
}

test('à l\'heure choisie : une notification par série, groupant les épisodes du jour, sur chaque appareil', async () => {
  const { db, push, ben, run } = scene();
  device(db, ben, FCM('tel'));
  device(db, ben, FCM('tablette'));
  assert.equal((await run('2026-11-13T07:59:00.000Z')).recorded, 0);   // 8 h 59 à Paris
  assert.equal(push.sent.length, 0);
  const r = await run('2026-11-13T08:00:00.000Z');
  assert.deepEqual(r, { users: 1, recorded: 2, notifications: 2, sent: 4, gone: 0, failed: 0, aborted: false });
  assert.deepEqual(push.sent.filter((x) => x.endpoint === FCM('tel')).map((x) => [x.title, x.body, x.ep]), [
    ['Severance', 'Reprise, 2 nouveaux épisodes : S2E1 à S2E2', epId(1, 2, 1)],
    ['Andor', 'Nouvel épisode : S1E2 · Épisode 1x2', epId(2, 1, 2)],
  ]);
  assert.ok(push.sent.every((x) => typeof x.id === 'number'));
  // Heures suivantes du même jour : rien de plus.
  push.sent.length = 0;
  await run('2026-11-13T09:00:00.000Z');
  await run('2026-11-13T22:00:00.000Z');
  assert.equal(push.sent.length, 0);
  // Le 20/11, l'épisode suivant.
  await run('2026-11-20T08:00:00.000Z');
  assert.deepEqual(push.sent.map((x) => [x.endpoint, x.ep]).sort(), [[FCM('tablette'), epId(1, 2, 3)], [FCM('tel'), epId(1, 2, 3)]]);
  assert.equal(history(db, ben).length, 3);
});

test('périmètre : séries suivies hors De côté, épisodes non vus sortis aujourd\'hui', async () => {
  const { db, push, ben, run } = scene();
  device(db, ben, FCM('tel'));
  seedShow(db, { id: 3, name: 'Mise de côté', seasons: [['2026-11-13']] });
  seedShow(db, { id: 4, name: 'Pas suivie', seasons: [['2026-11-13']] });
  seedShow(db, { id: 5, name: 'Abandonnée', seasons: [['2026-08-01', '2026-11-13']] });
  follow(db, ben, 3, 'shelved');
  watch(db, ben, epId(4, 1, 1), '2026-11-13T06:00:00.000Z');   // vue, mais série pas suivie
  follow(db, ben, 5, 'followed', '2026-07-01T00:00:00.000Z');   // épisode du 01/08 jamais vu : de côté par inactivité
  watch(db, ben, epId(2, 1, 2), '2026-11-13T07:00:00.000Z');   // l'épisode du jour d'Andor, déjà vu
  await run('2026-11-13T10:00:00.000Z');
  assert.deepEqual(push.sent.map((x) => x.title), ['Severance']);
});

test('fuseau de l\'utilisateur : heure et jour locaux', async () => {
  const { db, push, ben, run } = scene();
  db.prepare(`UPDATE users SET timezone = 'America/New_York', notif_hour = 20 WHERE id = ?`).run(ben);
  device(db, ben, FCM('tel'));
  await run('2026-11-13T08:00:00.000Z');   // 3 h à New York
  assert.equal(push.sent.length, 0);
  await run('2026-11-14T01:00:00.000Z');   // 20 h le 13 à New York
  assert.equal(push.sent.length, 2);
});

test('abonnement refusé (410) supprimé ; échec sur tous les appareils = réessayé à l\'heure suivante, sans doublon', async () => {
  const { db, push, ben, run } = scene();
  device(db, ben, FCM('ancien'));
  device(db, ben, FCM('tel'));
  push.results.set(FCM('ancien'), 'gone');
  push.results.set(FCM('tel'), 'failed');
  const r1 = await run('2026-11-13T08:00:00.000Z');
  assert.equal(r1.gone, 1);
  assert.equal(r1.failed, 2);
  assert.equal(r1.recorded, 2);
  assert.equal(r1.notifications, 0);
  assert.equal(subCount(db), 1);
  push.results.delete(FCM('tel'));
  const r2 = await run('2026-11-13T09:00:00.000Z');
  assert.equal(r2.recorded, 0);
  assert.equal(r2.notifications, 2);
  assert.deepEqual(push.sent.map((x) => x.endpoint), [FCM('tel'), FCM('tel')]);
  assert.equal(history(db, ben).length, 2);
});

test('sans appareil abonné (ou sans clés VAPID) : historique tenu, rien envoyé ; un appareil abonné le jour même reçoit', async () => {
  const { db, push, ben, run } = scene();
  const r = await run('2026-11-13T08:00:00.000Z');
  assert.equal(r.users, 0);
  assert.equal(r.recorded, 2);
  assert.equal(push.sent.length, 0);
  assert.deepEqual(history(db, ben).map((h) => [h.title, h.pushed]), [['Severance', 0], ['Andor', 0]]);
  device(db, ben, FCM('tel'));
  await run('2026-11-13T15:00:00.000Z');
  assert.deepEqual(push.sent.map((x) => x.title), ['Severance', 'Andor']);
  // Le lendemain, ce qui n'a pas été remis la veille ne part plus.
  const b = scene(undefined);
  assert.equal((await b.run('2026-11-13T08:00:00.000Z')).recorded, 2);
  device(b.db, b.ben, FCM('tel'));
  const late = new FakePush();
  await sendDueNotifications({ db: b.db, push: late, now: () => new Date('2026-11-14T08:00:00.000Z') });
  assert.equal(late.sent.length, 0);
});

test('sortie du jour : « Fin de saison » lu dans le catalogue (episodes.finale)', async () => {
  const { db, ben, run } = scene();
  db.prepare('UPDATE episodes SET finale = 1 WHERE id = ?').run(epId(2, 1, 2));
  await run('2026-11-13T08:00:00.000Z');
  assert.deepEqual(history(db, ben).find((h) => h.title === 'Andor')?.body, 'Fin de saison : S1E2 · Épisode 1x2');
});

test('sorties coupées dans les réglages : rien enregistré', async () => {
  const { db, push, ben, run } = scene();
  device(db, ben, FCM('tel'));
  db.prepare('UPDATE users SET notif_new_on = 0 WHERE id = ?').run(ben);
  assert.equal((await run('2026-11-13T10:00:00.000Z')).recorded, 0);
  assert.equal(push.sent.length, 0);
});

test('« Cette semaine » : jour et heure choisis, 7 jours suivants, suivies hors De côté, une fois par semaine, rien si vide', async () => {
  const db = testDb();
  const push = new FakePush();
  const ben = addUser(db, 'ben');
  db.prepare('UPDATE users SET notif_new_on = 0 WHERE id = ?').run(ben);
  // Dimanche 22/11. Semaine couverte : 23 → 29/11.
  seedShow(db, { id: 1, name: 'The Bear', seasons: [['2026-10-01'], ['2026-11-22', '2026-11-24', '2026-11-29']] });
  seedShow(db, { id: 2, name: 'Andor', seasons: [['2025-01-01'], ['2026-11-26', '2026-11-26']] });
  seedShow(db, { id: 3, name: 'Plus tard', seasons: [['2026-11-30']] });
  seedShow(db, { id: 4, name: 'De côté', seasons: [['2026-11-25']] });
  db.prepare('UPDATE episodes SET finale = 1 WHERE id = ?').run(epId(1, 2, 3));
  for (const id of [1, 2, 3]) follow(db, ben, id);
  follow(db, ben, 4, 'shelved');
  watch(db, ben, epId(1, 1, 1));
  watch(db, ben, epId(2, 1, 1));
  device(db, ben, FCM('tel'));
  const run = (iso: string) => sendDueNotifications({ db, push, now: () => new Date(iso) });
  await run('2026-11-22T07:00:00.000Z');   // 8 h
  assert.equal(push.sent.length, 0);
  await run('2026-11-22T08:00:00.000Z');   // 9 h
  assert.deepEqual(push.sent.map((x) => [x.title, x.body, x.upcoming]), [
    ['Cette semaine', 'The Bear (mar., fin de saison) et Andor (jeu., reprise)', true],
  ]);
  await run('2026-11-22T20:00:00.000Z');
  assert.equal(push.sent.length, 1);
  // Jour changé en cours de semaine : pas de second résumé avant 7 jours.
  db.prepare('UPDATE users SET week_day = 3 WHERE id = ?').run(ben);
  await run('2026-11-25T10:00:00.000Z');
  assert.equal(push.sent.length, 1);
  // Semaine suivante (mercredi 02/12, 3 → 9/12) : vide → rien.
  await run('2026-12-02T10:00:00.000Z');
  assert.equal(push.sent.length, 1);
  assert.deepEqual(history(db, ben).map((h) => h.day), ['2026-11-22']);
  // Coupé : rien.
  db.prepare('UPDATE users SET week_on = 0, week_day = 0 WHERE id = ?').run(ben);
  seedShow(db, { id: 5, name: 'Nouveau', seasons: [['2026-12-08']] });
  follow(db, ben, 5);
  await run('2026-12-06T10:00:00.000Z');
  assert.equal(history(db, ben).length, 1);
});

test('historique gardé 60 jours', async () => {
  const { db, ben, run } = scene();
  await run('2026-11-13T08:00:00.000Z');
  await run('2027-01-11T08:00:00.000Z');
  assert.equal(history(db, ben).length, 2);
  await run('2027-01-12T09:00:00.000Z');
  assert.equal(history(db, ben).length, 0);
});

// ---------- API ----------

const NOW = '2026-11-13T12:00:00.000Z';

function api(withPush = true) {
  const db = testDb();
  const push = new FakePush();
  const app = createApp({ db, catalog: new FakeCatalog(db, []), push: withPush ? push : undefined, now: () => new Date(NOW), siteUrl: 'http://series.test' });
  const req = async (method: string, path: string, cookie?: string, body?: unknown) => {
    const res = await app.request(path, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const user = (name: string) => {
    const id = addUser(db, name);
    const token = openSession({ db, now: new Date(NOW) }, id);
    return { id, token, cookie: `sid=${token}` };
  };
  const subscription = (endpoint: string) => ({ endpoint, expirationTime: null, keys: { p256dh: P256DH, auth: AUTH } });
  const rows = () => db.prepare('SELECT endpoint, user_id AS userId, session_hash AS sessionHash FROM push_subscriptions ORDER BY endpoint').all()
    .map((r) => ({ ...r }));
  return { db, push, req, user, subscription, rows };
}

test('GET /api/push/key : clé publique ; sans clés VAPID → 503 ; sans session → 401', async () => {
  const a = api();
  const u = a.user('ben');
  assert.deepEqual(await a.req('GET', '/api/push/key', u.cookie), { status: 200, body: { publicKey: 'cle-publique' } });
  assert.equal((await a.req('GET', '/api/push/key')).status, 401);
  const b = api(false);
  assert.deepEqual(await b.req('GET', '/api/push/key', b.user('ben').cookie), { status: 503, body: { error: 'push_unavailable' } });
});

test('PUT /api/push/subscription : rattaché à la session, idempotent, l\'appareil passe au dernier compte connecté', async () => {
  const a = api();
  const ben = a.user('ben');
  const lea = a.user('lea');
  assert.equal((await a.req('PUT', '/api/push/subscription', ben.cookie, a.subscription(FCM('tel')))).status, 204);
  assert.equal((await a.req('PUT', '/api/push/subscription', ben.cookie, a.subscription(FCM('tel')))).status, 204);
  assert.deepEqual(a.rows(), [{ endpoint: FCM('tel'), userId: ben.id, sessionHash: tokenHash(ben.token) }]);
  await a.req('PUT', '/api/push/subscription', lea.cookie, a.subscription(FCM('tel')));
  assert.deepEqual(a.rows(), [{ endpoint: FCM('tel'), userId: lea.id, sessionHash: tokenHash(lea.token) }]);
});

test('PUT /api/push/subscription : endpoint hors services push ou clés invalides → 400', async () => {
  const a = api();
  const u = a.user('ben');
  const bad = async (body: unknown, field: string) => assert.deepEqual(await a.req('PUT', '/api/push/subscription', u.cookie, body),
    { status: 400, body: { error: 'invalid_input', field } }, JSON.stringify(body));
  await bad(a.subscription('https://192.168.1.1/admin'), 'endpoint');
  await bad(a.subscription('http://fcm.googleapis.com/x'), 'endpoint');
  await bad({ ...a.subscription(FCM('x')), keys: { p256dh: 'abc', auth: AUTH } }, 'keys');
  await bad({ endpoint: FCM('x') }, 'keys');
  await bad({ ...a.subscription(FCM('x')), autre: 1 }, 'autre');
  assert.deepEqual(a.rows(), []);
});

test('DELETE /api/push/subscription : seulement l\'appareil du compte courant', async () => {
  const a = api();
  const ben = a.user('ben');
  const lea = a.user('lea');
  await a.req('PUT', '/api/push/subscription', ben.cookie, a.subscription(FCM('tel')));
  assert.equal((await a.req('DELETE', '/api/push/subscription', lea.cookie, { endpoint: FCM('tel') })).status, 204);
  assert.equal(a.rows().length, 1);
  assert.equal((await a.req('DELETE', '/api/push/subscription', ben.cookie, { endpoint: FCM('tel') })).status, 204);
  assert.deepEqual(a.rows(), []);
});

test('déconnexion et suppression du compte : abonnements supprimés', async () => {
  const a = api();
  const ben = a.user('ben');
  const ben2 = { cookie: `sid=${openSession({ db: a.db, now: new Date(NOW) }, ben.id)}` };
  await a.req('PUT', '/api/push/subscription', ben.cookie, a.subscription(FCM('tel')));
  await a.req('PUT', '/api/push/subscription', ben2.cookie, a.subscription(FCM('tablette')));
  assert.equal((await a.req('POST', '/api/auth/logout', ben.cookie, {})).status, 204);
  assert.deepEqual(a.rows().map((r) => r.endpoint), [FCM('tablette')]);
  a.db.prepare(`INSERT INTO notifications (user_id, kind, day, show_id, title, body, data, created_at) VALUES (?, 'episodes', '2026-11-13', 1, 'X', 'Y', '{}', ?)`).run(ben.id, NOW);
  eraseAccount({ db: a.db, now: new Date(NOW) }, ben.id);
  assert.deepEqual(a.rows(), []);
  assert.equal((a.db.prepare('SELECT count(*) AS n FROM notifications').get() as { n: number }).n, 0);
});

test('POST /api/push/test : vers l\'appareil donné ; inconnu → 404 ; refusé → abonnement supprimé', async () => {
  const a = api();
  const u = a.user('ben');
  assert.equal((await a.req('POST', '/api/push/test', u.cookie, { endpoint: FCM('tel') })).status, 404);
  await a.req('PUT', '/api/push/subscription', u.cookie, a.subscription(FCM('tel')));
  assert.deepEqual(await a.req('POST', '/api/push/test', u.cookie, { endpoint: FCM('tel') }), { status: 200, body: { result: 'sent' } });
  assert.deepEqual(a.push.sent.map((x) => x.endpoint), [FCM('tel')]);
  a.push.results.set(FCM('tel'), 'gone');
  assert.deepEqual((await a.req('POST', '/api/push/test', u.cookie, { endpoint: FCM('tel') })).body, { result: 'gone' });
  assert.deepEqual(a.rows(), []);
});

// ---------- historique (API) ----------

test('GET /api/notifications : plus récentes d\'abord, lu tel qu\'au moment de la lecture ; POST read jusqu\'à upTo ; par compte', async () => {
  const a = api();
  const ben = a.user('ben');
  const lea = a.user('lea');
  const add = (userId: number, kind: string, title: string, data: unknown) => (a.db.prepare(`INSERT INTO notifications
    (user_id, kind, day, show_id, title, body, data, created_at) VALUES (?, ?, '2026-11-13', NULL, ?, 'corps', ?, ?) RETURNING id`)
    .get(userId, kind, title, JSON.stringify(data), NOW) as { id: number }).id;
  const open = { show: 7, name: 'S', season: 2, number: 1, ep: 71 };
  const entries = [{ show: 7, name: 'S', day: '2026-11-15', count: 1, premiere: true, finale: false }];
  const n1 = add(ben.id, 'episodes', 'S', { open });
  const n2 = add(ben.id, 'week', 'Cette semaine', { entries });
  add(lea.id, 'episodes', 'Autre', {});
  assert.deepEqual(await a.req('GET', '/api/notifications/unread', ben.cookie), { status: 200, body: { count: 2 } });
  const list = await a.req('GET', '/api/notifications', ben.cookie);
  assert.deepEqual(list.body.items.map((i: { id: number; read: boolean }) => [i.id, i.read]), [[n2, false], [n1, false]]);
  assert.deepEqual(list.body.items[0].entries, entries);
  assert.equal(list.body.items[0].open, null);
  assert.deepEqual(list.body.items[1].open, open);
  // Entrée reprise de l'ancienne trace : série seule, sans épisode.
  const old = (a.db.prepare(`INSERT INTO notifications (user_id, kind, day, show_id, title, body, data, created_at, read_at)
    VALUES (?, 'episodes', '2026-11-12', 7, 'S', 'Nouveaux épisodes', '{}', ?, ?) RETURNING id`).get(ben.id, NOW, NOW) as { id: number }).id;
  const legacy = (await a.req('GET', '/api/notifications', ben.cookie)).body.items.find((i: { id: number }) => i.id === old);
  assert.deepEqual([legacy.show, legacy.open], [7, null]);
  // Page affichée : lues jusqu'à n1 seulement (n2 arrivée après).
  assert.equal((await a.req('POST', '/api/notifications/read', ben.cookie, { upTo: n1 })).status, 204);
  assert.deepEqual((await a.req('GET', '/api/notifications/unread', ben.cookie)).body, { count: 1 });
  // Notification touchée ; celle d'un autre compte ne bouge pas.
  assert.equal((await a.req('POST', `/api/notifications/${n2}/read`, ben.cookie)).status, 204);
  assert.deepEqual((await a.req('GET', '/api/notifications/unread', ben.cookie)).body, { count: 0 });
  assert.equal((await a.req('POST', `/api/notifications/${n1}/read`, lea.cookie)).status, 204);
  assert.deepEqual((await a.req('GET', '/api/notifications/unread', lea.cookie)).body, { count: 1 });
  assert.equal((await a.req('GET', '/api/notifications', lea.cookie)).body.items.length, 1);
  assert.equal((await a.req('POST', '/api/notifications/read', ben.cookie, { upTo: 'x' })).status, 400);
  assert.equal((await a.req('GET', '/api/notifications')).status, 401);
});

test('PATCH /api/me : réglages des notifications (sorties, « Cette semaine ») validés', async () => {
  const a = api();
  const u = a.user('ben');
  const me = (await a.req('GET', '/api/me', u.cookie)).body;
  assert.deepEqual([me.notifNew, me.notifHour, me.weekOn, me.weekDay, me.weekHour], [true, 9, true, 0, 9]);
  const r = await a.req('PATCH', '/api/me', u.cookie, { notifNew: false, weekOn: false, weekDay: 3, weekHour: 18 });
  assert.deepEqual([r.body.notifNew, r.body.weekOn, r.body.weekDay, r.body.weekHour], [false, false, 3, 18]);
  for (const bad of [{ weekDay: 7 }, { weekHour: 24 }, { weekOn: 1 }, { notifNew: 'oui' }]) {
    assert.equal((await a.req('PATCH', '/api/me', u.cookie, bad)).status, 400, JSON.stringify(bad));
  }
});
