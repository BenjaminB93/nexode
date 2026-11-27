// Notifications : sorties (une par série et par jour, à l'heure choisie) et résumé « Cette semaine » (jour et heure choisis),
// dans le fuseau de l'utilisateur. Chacune est enregistrée dans l'historique du compte, puis envoyée aux appareils abonnés.
import { addDays, weekdayOf } from './dates.ts';

// finale : fin de saison selon TMDB (absent = non).
export type NotifEpisode = { id: number; season: number; number: number; title: string | null; finale?: boolean };

// Ouvert au toucher : la fiche de l'épisode (le premier du jour pour la série).
export type NotifTarget = { show: number; name: string; season: number; number: number; ep: number };

// Une ligne du résumé : une série, son premier jour de sortie dans la semaine, le nombre d'épisodes.
// premiere : reprise (premier épisode d'une saison ≥ 2) ; finale : fin de saison selon TMDB.
export type WeekEntry = { show: number; name: string; day: string; count: number; premiere: boolean; finale: boolean };

export type NotifKind = 'episodes' | 'week';

// Contenu envoyé au service worker (public/sw.js). id : entrée de l'historique (marquée lue au toucher).
// open : fiche de l'épisode, « À venir » (upcoming) ou null (l'appli s'ouvre sur son écran courant).
export type NotifOpen = NotifTarget | { upcoming: true };
export type NotifPayload = { id: number | null; title: string; body: string; tag: string; open: NotifOpen | null };

// Ce que l'historique garde d'une notification (data = JSON stocké avec elle).
export type NotifContent = { title: string; body: string; data: { open?: NotifTarget; entries?: WeekEntry[] } };

// Heure passée = due : une échéance horaire manquée (redémarrage) est rattrapée dans la journée.
export const isDue = (localHour: number, notifHour: number): boolean => localHour >= notifHour;

// Résumé dû : le jour choisi, une fois l'heure passée.
export const isWeekDue = (day: string, localHour: number, weekDay: number, weekHour: number): boolean =>
  weekdayOf(day) === weekDay && localHour >= weekHour;

// Semaine couverte par un résumé envoyé le jour day : les 7 jours suivants (les sorties du jour ont leur propre notification).
export const weekRange = (day: string): { from: string; to: string } => ({ from: addDays(day, 1), to: addDays(day, 7) });

const code = (e: { season: number; number: number }) => `S${e.season}E${e.number}`;
const isPremiere = (e: { season: number; number: number }) => e.season >= 2 && e.number === 1;

export function notificationFor(show: { id: number; name: string }, episodes: readonly NotifEpisode[]): NotifContent {
  if (!episodes.length) throw new RangeError(`aucun épisode pour la série ${show.id}`);
  const list = [...episodes].sort((a, b) => a.season - b.season || a.number - b.number);
  const first = list[0]!;
  // « Reprise », « Fin de saison », ou les deux (saison d'un seul épisode).
  const marks = [isPremiere(first) ? 'reprise' : '', list.some((e) => e.finale) ? 'fin de saison' : ''].filter(Boolean).join(' et ');
  const mark = marks && marks.charAt(0).toUpperCase() + marks.slice(1);
  const body = list.length === 1
    ? `${mark || 'Nouvel épisode'} : ${code(first)}${first.title ? ` · ${first.title}` : ''}`
    : `${mark ? `${mark}, ` : ''}${list.length} nouveaux épisodes : ${code(first)} à ${code(list.at(-1)!)}`;
  return {
    title: show.name,
    body,
    data: { open: { show: show.id, name: show.name, season: first.season, number: first.number, ep: first.id } },
  };
}

export type WeekEpisode = { showId: number; name: string; season: number; number: number; airDate: string; finale: boolean };

// Une entrée par série, dans l'ordre de sortie (puis par nom).
export function weekEntries(episodes: readonly WeekEpisode[]): WeekEntry[] {
  const byShow = new Map<number, WeekEntry>();
  for (const e of episodes) {
    const cur = byShow.get(e.showId);
    if (!cur) {
      byShow.set(e.showId, { show: e.showId, name: e.name, day: e.airDate, count: 1, premiere: isPremiere(e), finale: e.finale });
      continue;
    }
    cur.count++;
    if (e.airDate < cur.day) cur.day = e.airDate;
    cur.premiere ||= isPremiere(e);
    cur.finale ||= e.finale;
  }
  return [...byShow.values()].sort((a, b) => a.day.localeCompare(b.day) || a.name.localeCompare(b.name, 'fr'));
}

const WEEKDAYS = ['dim.', 'lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.'];
// Au-delà, « et N autres » : une notification repliée n'affiche que quelques lignes.
export const WEEK_BODY_MAX = 5;

export function weekNotification(entries: readonly WeekEntry[]): NotifContent {
  if (!entries.length) throw new RangeError('semaine vide');
  const label = (e: WeekEntry) => `${e.name} (${[WEEKDAYS[weekdayOf(e.day)], e.premiere ? 'reprise' : '', e.finale ? 'fin de saison' : '']
    .filter(Boolean).join(', ')})`;
  const shown = entries.length > WEEK_BODY_MAX ? entries.slice(0, WEEK_BODY_MAX - 1) : entries;
  const rest = entries.length - shown.length;
  const labels = shown.map(label);
  const body = rest ? `${labels.join(', ')} et ${rest} autres` : labels.length > 1
    ? `${labels.slice(0, -1).join(', ')} et ${labels.at(-1)}` : labels[0]!;
  return { title: 'Cette semaine', body, data: { entries: [...entries] } };
}

// Contenu envoyé pour une entrée de l'historique.
export function payloadOf(n: { id: number; kind: NotifKind; showId: number | null; title: string; body: string; data: NotifContent['data'] }): NotifPayload {
  return {
    id: n.id,
    title: n.title,
    body: n.body,
    tag: n.kind === 'week' ? 'week' : `show-${n.showId}`,
    open: n.kind === 'week' ? { upcoming: true } : n.data.open ?? null,
  };
}

// Heure locale (0-23) d'un instant dans un fuseau IANA.
export function localHour(now: Date, timezone: string): number {
  const h = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hourCycle: 'h23', hour: 'numeric' }).format(now);
  return Number(h);
}

// Services push des navigateurs (Chrome/Android et dérivés, Safari/iOS, Firefox, Edge). Le serveur poste vers l'endpoint
// fourni par le client : hors de ces domaines, ce serait une requête vers n'importe quelle adresse (réseau interne compris).
const PUSH_HOSTS = ['.googleapis.com', '.push.apple.com', '.push.services.mozilla.com', '.notify.windows.com'];

export function isPushEndpoint(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && url.port === '' && url.username === '' && url.password === ''
    && PUSH_HOSTS.some((h) => `.${url.hostname}`.endsWith(h));
}

// Clés du navigateur (base64url sans remplissage) : p256dh = point P-256 non compressé (65 octets), auth = 16 octets.
export function isPushKeys(p256dh: string, auth: string): boolean {
  const bytes = (s: string) => (/^[A-Za-z0-9_-]+$/.test(s) ? Buffer.from(s, 'base64url') : null);
  const p = bytes(p256dh);
  const a = bytes(auth);
  return p !== null && p.length === 65 && p[0] === 4 && a !== null && a.length === 16;
}
