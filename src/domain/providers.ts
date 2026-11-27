// « Où regarder » : plateformes d'abonnement par saison (données JustWatch via TMDB), regroupées pour la fiche série.

export type ProviderItem = { id: number; name: string; logoPath: string | null };
export type SeasonProviders = { season: number; items: readonly ProviderItem[] };   // items triés par priorité
export type ProviderGroup = { from: number; to: number; label: string | null; items: ProviderItem[] };

// Diffuseur d'origine TMDB (networks) → plateforme JustWatch, pour les seules plateformes qui diffusent leurs productions
// partout où elles sont proposées. Les chaînes (HBO, AMC, BBC…) n'y sont pas : leurs séries changent de main selon le pays.
export const NETWORK_PROVIDER: Readonly<Record<number, number>> = {
  213: 8,       // Netflix
  2739: 337,    // Disney+
  2552: 350,    // Apple TV
  1024: 119,    // Prime Video
  3186: 1899,   // HBO Max
  8304: 1899,   // HBO Max
};

export function originProviderIds(networkIds: readonly number[]): number[] {
  return [...new Set(networkIds.map((n) => NETWORK_PROVIDER[n]).filter((p): p is number => p !== undefined))];
}

// Plateformes de chaque saison :
// - saison renseignée : ses plateformes ;
// - aucune saison renseignée mais la série l'est (Disney+ en France) : celles de la série ;
// - saison sortie et vide alors qu'une autre est renseignée : vide (pas en abonnement) ;
// - saison pas encore sortie (JustWatch ne liste que ce qu'on peut regarder aujourd'hui) : celles de la série, sinon la
//   plateforme d'origine (origin, déjà filtrée sur le pays).
export function resolveSeasonProviders(
  seasons: readonly SeasonProviders[], show: readonly ProviderItem[], unaired: ReadonlySet<number>, origin: readonly ProviderItem[],
): SeasonProviders[] {
  const anySeason = seasons.some((s) => s.items.length);
  return seasons.map((s) => {
    if (s.items.length) return s;
    if (!anySeason && show.length) return { season: s.season, items: show };
    if (unaired.has(s.season)) return { season: s.season, items: show.length ? show : origin };
    return s;
  });
}

// Plateforme principale (la première par priorité) de chaque saison qui en a une.
export function mainProviderBySeason(seasons: readonly SeasonProviders[]): Record<number, ProviderItem> {
  const out: Record<number, ProviderItem> = {};
  for (const s of seasons) if (s.items[0]) out[s.season] = s.items[0];
  return out;
}

// Libellé (« Saison 1 », « Saisons 2–3 ») seulement s'il y a plusieurs groupes. Une saison sans plateforme coupe le groupe.
export function providerGroups(seasons: readonly SeasonProviders[]): ProviderGroup[] {
  const groups: { sig: string; from: number; to: number; items: ProviderItem[] }[] = [];
  for (const s of [...seasons].sort((a, b) => a.season - b.season)) {
    if (!s.items.length) continue;
    const sig = s.items.map((p) => p.id).join(',');
    const last = groups.at(-1);
    if (last && last.sig === sig && last.to === s.season - 1) last.to = s.season;
    else groups.push({ sig, from: s.season, to: s.season, items: [...s.items] });
  }
  return groups.map((g) => ({
    from: g.from,
    to: g.to,
    label: groups.length > 1 ? (g.from === g.to ? `Saison ${g.from}` : `Saisons ${g.from}–${g.to}`) : null,
    items: g.items,
  }));
}
