import { localDate } from '../domain/dates.ts';
import { type ShelfReason, buildShelf, buildToWatch, buildUpcoming } from '../domain/lists.ts';
import { mainProviderBySeason } from '../domain/providers.ts';
import { type EpisodeRow, type HistoryCursor, type ShowRow, getHistory, getSeasonCounts, getUserShows } from '../infra/repos.ts';
import { type Ctx, InvalidInputError, today } from './context.ts';
import { seasonProvidersOf, unairedSeasons } from './providers.ts';
import { type LoadedShow, episodeView, loadShows, seriesRow, showRef } from './state.ts';

function followedShows(ctx: Pick<Ctx, 'db' | 'now' | 'user'>): LoadedShow[] {
  return [...loadShows(ctx, getUserShows(ctx.db, ctx.user.id).map((f) => f.showId)).values()];
}

// Saisons des épisodes que montrent les cartes de la timeline, par série : « À regarder » (prochain et suivants connus du
// client) et « À venir ». C'est ce que le relevé de nuit des plateformes doit couvrir.
export function timelineSeasons(ctx: Pick<Ctx, 'db' | 'now' | 'user'>): Map<number, number[]> {
  const entries = followedShows(ctx);
  const out = new Map<number, Set<number>>();
  const add = (showId: number, season: number) => out.set(showId, (out.get(showId) ?? new Set()).add(season));
  for (const x of buildToWatch(entries)) for (const e of [x.next, ...x.upNext]) add(x.show.id, e.season);
  for (const x of buildUpcoming(entries)) add(x.show.id, x.episode.season);
  return new Map([...out].map(([id, seasons]) => [id, [...seasons].sort((a, b) => a - b)]));
}

// Écran « En cours » : À regarder + À venir.
// Logo des cartes : plateforme principale de la saison (pays de l'utilisateur), d'après le cache ; absente si inconnue.
// « À regarder » reçoit celle de chaque saison (la carte change d'épisode au swipe), « À venir » celle de son épisode.
export function timeline(ctx: Ctx) {
  const entries = followedShows(ctx);
  const toWatch = buildToWatch(entries);
  const upcoming = buildUpcoming(entries);
  const day = today(ctx);
  const shown = new Set([...toWatch.map((x) => x.show.id), ...upcoming.map((x) => x.show.id)]);
  const shows = entries.filter((s) => shown.has(s.show.id)).map((s) => {
    const seasons = [...new Set(s.episodes.map((e) => e.season))];
    return { id: s.show.id, seasons, unaired: unairedSeasons(seasons, s.episodes, day) };
  });
  const main = new Map([...seasonProvidersOf(ctx.db, ctx.user.country, shows)].map(([id, list]) => [id, mainProviderBySeason(list)]));
  return {
    today: day,
    toWatch: toWatch.map((x) => ({
      show: showRef(x.show), next: episodeView(x.next), upNext: x.upNext.map(episodeView), remaining: x.remaining,
      providers: main.get(x.show.id) ?? {},
    })),
    upcoming: upcoming.map((x) => ({
      show: showRef(x.show), episode: episodeView(x.episode), more: x.more, provider: main.get(x.show.id)?.[x.episode.season] ?? null,
    })),
  };
}

// Écran « De côté ».
export function shelf(ctx: Ctx) {
  const { notStarted, abandoned } = buildShelf(followedShows(ctx));
  const card = (c: { show: ShowRow; reason: ShelfReason; next: EpisodeRow | null; remaining: number }) =>
    ({ show: showRef(c.show), reason: c.reason, next: c.next ? episodeView(c.next) : null, remaining: c.remaining });
  return { notStarted: notStarted.map(card), abandoned: abandoned.map(card) };
}

// « Mes séries » : séries suivies et de côté, par nom.
export function myShows(ctx: Ctx) {
  const entries = followedShows(ctx);
  const counts = getSeasonCounts(ctx.db, entries.map((s) => s.show.id));
  return entries
    .sort((a, b) => a.show.name.localeCompare(b.show.name, 'fr') || a.show.id - b.show.id)
    .map((s) => seriesRow(s, counts.get(s.show.id) ?? 0));
}

// ---------- historique ----------

export const HISTORY_PAGE = 40;

export function encodeCursor(c: HistoryCursor): string {
  return Buffer.from(`${c.watchedAt}|${c.episodeId}`).toString('base64url');
}

export function decodeCursor(raw: string): HistoryCursor {
  const m = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\|([1-9]\d*)$/.exec(Buffer.from(raw, 'base64url').toString('utf8'));
  if (!m) throw new InvalidInputError('before');
  return { watchedAt: m[1] as string, episodeId: Number(m[2]) };
}

// Épisodes vus, toutes séries (même non suivies), du plus récent au plus ancien. next = curseur de la page suivante.
// Épisode retiré chez TMDB : retired = true (numéro d'origine conservé).
export function history(ctx: Ctx, before: HistoryCursor | null, limit = HISTORY_PAGE) {
  const rows = getHistory(ctx.db, ctx.user.id, before, limit + 1);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map((r) => ({
      episodeId: r.episodeId,
      watchedAt: r.watchedAt,
      watchedDay: localDate(r.watchedAt, ctx.user.timezone),
      show: { id: r.showId, name: r.showName, posterPath: r.posterPath },
      season: r.season,
      number: r.number,
      retired: r.retired === 1,
      title: r.title,
      titleIsVo: r.titleIsVo === 1,
    })),
    next: rows.length > limit && last ? encodeCursor({ watchedAt: last.watchedAt, episodeId: last.episodeId }) : null,
  };
}
