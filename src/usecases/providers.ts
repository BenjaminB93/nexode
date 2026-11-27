import type { Db } from '../db/index.ts';
import { type ProviderItem, type SeasonProviders, originProviderIds, resolveSeasonProviders } from '../domain/providers.ts';
import { type ProviderRow, getProvidersOfShows, getProvidersSeenIn, getShowNetworks } from '../infra/repos.ts';

// Plateformes par saison de plusieurs séries, pour un pays, à partir du cache (aucun appel TMDB).
// seasons : numéros des saisons à couvrir ; unaired : celles qui n'ont encore aucun épisode sorti.

export type ShowSeasons = { id: number; seasons: readonly number[]; unaired: ReadonlySet<number> };

const item = (p: ProviderRow): ProviderItem => ({ id: p.id, name: p.name, logoPath: p.logoPath });

export function seasonProvidersOf(db: Db, country: string, shows: readonly ShowSeasons[]): Map<number, SeasonProviders[]> {
  const showIds = shows.map((s) => s.id);
  const byShow = new Map<number, ProviderRow[]>();
  for (const p of getProvidersOfShows(db, showIds, country)) byShow.set(p.showId, [...(byShow.get(p.showId) ?? []), p]);
  const networks = getShowNetworks(db, showIds);
  const origins = new Map<number, number[]>(shows.map((s) => [s.id, originProviderIds(networks.get(s.id) ?? [])]));
  const seen = new Map(getProvidersSeenIn(db, country, [...new Set([...origins.values()].flat())]).map((p) => [p.id, item(p)]));
  const out = new Map<number, SeasonProviders[]>();
  for (const s of shows) {
    const rows = byShow.get(s.id) ?? [];
    const of = (season: number) => rows.filter((p) => p.season === season).map(item);
    const origin = (origins.get(s.id) ?? []).map((id) => seen.get(id)).filter((p): p is ProviderItem => p !== undefined);
    out.set(s.id, resolveSeasonProviders(s.seasons.map((n) => ({ season: n, items: of(n) })), of(0), s.unaired, origin));
  }
  return out;
}

// Saisons sans aucun épisode sorti (ou sans épisode connu) parmi seasons.
export function unairedSeasons(seasons: readonly number[], episodes: readonly { season: number; airDate: string | null }[], today: string): Set<number> {
  const aired = new Set(episodes.filter((e) => e.airDate !== null && e.airDate <= today).map((e) => e.season));
  return new Set(seasons.filter((n) => !aired.has(n)));
}
