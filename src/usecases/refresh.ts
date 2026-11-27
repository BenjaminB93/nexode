import { setTimeout as delay } from 'node:timers/promises';
import type { Db } from '../db/index.ts';
import { deleteExpiredSessions, deleteStaleResetTokens, listAllUsers, listTrackedShowIds } from '../infra/repos.ts';
import type { Catalog } from '../ports.ts';
import { timelineSeasons } from './lists.ts';

// Maintenance quotidienne : purge des sessions et liens périmés, rafraîchissement TMDB des séries suivies ou de côté,
// puis plateformes des cartes de la timeline (logos).

const DAY_MS = 86_400_000;
export const RESET_KEEP_MS = 30 * DAY_MS;   // un lien de réinitialisation expiré ou utilisé reste 30 jours
export const REFRESH_PAUSE_MS = 250;        // entre deux séries, pour rester sobre envers TMDB

export type RefreshReport = { total: number; refreshed: number; failed: number; aborted: boolean };
// purgedResets : null si la purge a échoué ; refresh, providers : null sans catalogue.
export type DailyReport = { purgedResets: number | null; refresh: RefreshReport | null; providers: RefreshReport | null };

export type DailyDeps = {
  db: Db;
  catalog: Catalog | undefined;             // absent (pas de jeton TMDB) : purge seule
  now?: () => Date;
  signal?: AbortSignal;                     // arrêt entre deux séries
  pauseMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  warn?: (message: string) => void;
};

const abortableSleep = (ms: number, signal?: AbortSignal) => delay(ms, undefined, { signal }).catch(() => {});

// Sessions expirées, et liens de réinitialisation expirés ou utilisés depuis plus de 30 jours. Renvoie le nombre de liens supprimés.
export function purgeExpired(db: Db, now: Date): number {
  deleteExpiredSessions(db, now.toISOString());
  return deleteStaleResetTokens(db, new Date(now.getTime() - RESET_KEEP_MS).toISOString());
}

// Une série à la fois ; un échec est journalisé (id, message) et la suite continue.
export async function refreshTrackedShows(
  { db, catalog, signal, pauseMs = REFRESH_PAUSE_MS, sleep = abortableSleep, warn = console.warn }: DailyDeps & { catalog: Catalog },
): Promise<RefreshReport> {
  const ids = listTrackedShowIds(db);
  const report: RefreshReport = { total: ids.length, refreshed: 0, failed: 0, aborted: false };
  for (const [i, id] of ids.entries()) {
    if (i > 0) await sleep(pauseMs, signal);
    if (signal?.aborted) {
      report.aborted = true;
      break;
    }
    try {
      await catalog.refreshShow(id);
      report.refreshed++;
    } catch (err) {
      report.failed++;
      warn(`rafraîchissement de la série ${id} en échec : ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return report;
}

// Plateformes des séries de la timeline (« À regarder », « À venir ») de chaque compte, dans son pays : seulement les
// saisons que les cartes montrent (plus le relevé de la série), environ 2 appels TMDB par série. Un relevé de moins de 24 h
// n'est pas refait.
export async function refreshTimelineProviders(
  { db, catalog, now = () => new Date(), signal, pauseMs = REFRESH_PAUSE_MS, sleep = abortableSleep, warn = console.warn }: DailyDeps & { catalog: Catalog },
): Promise<RefreshReport> {
  const wanted = new Map<string, { showId: number; country: string; seasons: Set<number> }>();
  for (const user of listAllUsers(db)) {
    for (const [showId, seasons] of timelineSeasons({ db, now: now(), user })) {
      const key = `${showId}:${user.country}`;
      const w = wanted.get(key) ?? { showId, country: user.country, seasons: new Set<number>() };
      for (const n of seasons) w.seasons.add(n);
      wanted.set(key, w);
    }
  }
  const report: RefreshReport = { total: wanted.size, refreshed: 0, failed: 0, aborted: false };
  for (const [i, w] of [...wanted.values()].entries()) {
    if (i > 0) await sleep(pauseMs, signal);
    if (signal?.aborted) {
      report.aborted = true;
      break;
    }
    try {
      await catalog.ensureProviders(w.showId, w.country, [...w.seasons].sort((a, b) => a - b));
      report.refreshed++;
    } catch (err) {
      report.failed++;
      warn(`plateformes de la série ${w.showId} (${w.country}) en échec : ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return report;
}

// Purge et rafraîchissement sont indépendants : l'échec de l'une (ex. base verrouillée) n'empêche pas l'autre.
export async function dailyMaintenance(deps: DailyDeps): Promise<DailyReport> {
  let purgedResets: number | null = null;
  try {
    purgedResets = purgeExpired(deps.db, (deps.now ?? (() => new Date()))());
  } catch (err) {
    (deps.warn ?? console.warn)(`purge en échec : ${err instanceof Error ? err.message : String(err)}`);
  }
  const refresh = deps.catalog ? await refreshTrackedShows({ ...deps, catalog: deps.catalog }) : null;
  const providers = deps.catalog && !refresh?.aborted ? await refreshTimelineProviders({ ...deps, catalog: deps.catalog }) : null;
  return { purgedResets, refresh, providers };
}

export function describePurge(purgedResets: number | null): string {
  return purgedResets === null ? 'purge en échec' : `${purgedResets} liens de réinitialisation purgés, sessions expirées purgées`;
}

export function describeRefresh(r: RefreshReport, what = 'séries rafraîchies'): string {
  return `${r.refreshed}/${r.total} ${what}, ${r.failed} en échec${r.aborted ? ', interrompu' : ''}`;
}
