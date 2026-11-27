import type { Db } from '../db/index.ts';
import { addDays, todayIn } from '../domain/dates.ts';
import {
  type NotifContent, type NotifEpisode, isDue, isWeekDue, localHour, notificationFor, payloadOf, weekEntries, weekNotification, weekRange,
} from '../domain/notifications.ts';
import {
  type NotifEpisodeRow, type NotifUserRow, deleteNotificationsBefore, deletePushEndpoint, getNotifiableEpisodes, getWeekEpisodes,
  hasWeekNotificationSince, insertNotification, listNotifUsers, listPushSubscriptions, listUnpushedNotifications, setNotificationPushed,
} from '../infra/repos.ts';
import type { Push } from '../ports.ts';
import { loadShows } from './state.ts';

// Tâche horaire, pour chaque compte (dans son fuseau) :
// 1. sorties : à l'heure choisie passée, une notification par série suivie hors « De côté » ayant un épisode non vu qui sort
//    aujourd'hui (jamais deux fois la même série le même jour) ;
// 2. « Cette semaine » : le jour et l'heure choisis passés, le résumé des 7 jours suivants (rien si la semaine est vide) ;
// 3. envoi aux appareils abonnés de ce qui a été créé aujourd'hui et pas encore remis. Un envoi qui échoue partout est
//    réessayé à l'heure suivante ; un appareil abonné plus tard dans la journée reçoit ce qui est en attente.
// Tout est enregistré dans l'historique du compte, même sans appareil abonné.

export type NotifyReport = { users: number; recorded: number; notifications: number; sent: number; gone: number; failed: number; aborted: boolean };

export type NotifyDeps = { db: Db; push?: Push; now?: () => Date; signal?: AbortSignal };

export const HISTORY_KEEP_DAYS = 60;

export async function sendDueNotifications({ db, push, now = () => new Date(), signal }: NotifyDeps): Promise<NotifyReport> {
  const report: NotifyReport = { users: 0, recorded: 0, notifications: 0, sent: 0, gone: 0, failed: 0, aborted: false };
  const start = now();
  deleteNotificationsBefore(db, new Date(start.getTime() - HISTORY_KEEP_DAYS * 86_400_000).toISOString());
  for (const user of listNotifUsers(db)) {
    if (signal?.aborted) {
      report.aborted = true;
      break;
    }
    const day = todayIn(user.timezone, start);
    report.recorded += recordDue(db, user, start, day);
    if (push && await pushPending(db, push, user.id, day, report, now)) report.users++;
  }
  return report;
}

function recordDue(db: Db, user: NotifUserRow, start: Date, day: string): number {
  const hour = localHour(start, user.timezone);
  const record = (kind: 'episodes' | 'week', showId: number | null, c: NotifContent) => insertNotification(db, {
    userId: user.id, kind, day, showId, title: c.title, body: c.body, data: c.data, createdAt: start.toISOString(),
  });
  let n = 0;
  if (user.notifNewOn && isDue(hour, user.notifHour)) {
    const byShow = new Map<number, NotifEpisodeRow[]>();
    for (const e of getNotifiableEpisodes(db, user.id, day)) byShow.set(e.showId, [...(byShow.get(e.showId) ?? []), e]);
    const loaded = loadShows({ db, now: start, user }, [...byShow.keys()]);
    for (const [showId, episodes] of byShow) {
      const s = loaded.get(showId);
      if (!s || s.relation !== 'on') continue;
      record('episodes', showId, notificationFor({ id: showId, name: s.show.name }, episodes.map((e): NotifEpisode => ({ ...e, finale: e.finale === 1 }))));
      n++;
    }
  }
  if (user.weekOn && isWeekDue(day, hour, user.weekDay, user.weekHour) && !hasWeekNotificationSince(db, user.id, addDays(day, -6))) {
    const { from, to } = weekRange(day);
    const episodes = getWeekEpisodes(db, user.id, from, to);
    const loaded = loadShows({ db, now: start, user }, [...new Set(episodes.map((e) => e.showId))]);
    const entries = weekEntries(episodes.filter((e) => loaded.get(e.showId)?.relation === 'on').map((e) => ({ ...e, finale: e.finale === 1 })));
    if (entries.length) {
      record('week', null, weekNotification(entries));
      n++;
    }
  }
  return n;
}

// true si au moins une notification a été remise à un appareil.
async function pushPending(db: Db, push: Push, userId: number, day: string, report: NotifyReport, now: () => Date): Promise<boolean> {
  const pending = listUnpushedNotifications(db, userId, day);
  if (!pending.length) return false;
  let subs = listPushSubscriptions(db, userId);
  let any = false;
  for (const n of pending) {
    if (!subs.length) break;
    const payload = payloadOf({ ...n, data: JSON.parse(n.data) as NotifContent['data'] });
    let delivered = false;
    const gone = new Set<string>();
    for (const sub of subs) {
      const r = await push.send(sub, payload);
      report[r]++;
      if (r === 'sent') delivered = true;
      if (r === 'gone') {
        deletePushEndpoint(db, sub.endpoint);
        gone.add(sub.endpoint);
      }
    }
    subs = subs.filter((sub) => !gone.has(sub.endpoint));
    if (delivered) {
      setNotificationPushed(db, n.id, now().toISOString());
      report.notifications++;
      any = true;
    }
  }
  return any;
}

export function describeNotify(r: NotifyReport): string {
  return `${r.recorded} notifications créées, ${r.notifications} remises pour ${r.users} comptes `
    + `(${r.sent} envois, ${r.gone} abonnements supprimés, ${r.failed} échecs)` + (r.aborted ? ', interrompu' : '');
}
