// @ts-check
// Page « Notifications » (cloche de « En cours ») : notifications des 60 derniers jours, plus récentes d'abord.
// Non lue = cadre ambre, selon l'état au chargement de la page (le serveur les a déjà marquées lues).
// Sorties : toucher ouvre la fiche de l'épisode. « Cette semaine » : liste complète, toucher une série ouvre sa fiche.
import { html } from '../../vendor/htm-preact-3.1.1.js';
import { cap, dayLabel, fDay, fTime, localDay, plural } from '../format.js';
import { loadError, navHeader } from '../components.js';

// Pas de sélection de texte : un toucher ouvre, il ne doit jamais sélectionner (ni proposer une recherche).
const CARD = '-webkit-user-select: none; user-select: none; -webkit-touch-callout: none; display: flex; flex-direction: column; gap: 4px; width: 100%; box-sizing: border-box; padding: 12px 14px; border-radius: 14px; background: var(--card); text-align: left; font: inherit; color: var(--fg)';

/** @param {import('../app.js').App} app @param {any} st */
export function viewNotifs(app, st) {
  const today = app.today();
  const tz = app.tz();
  const items = st.notifs;
  /** @param {any} n */
  const when = (n) => dayLabel(localDay(n.createdAt, tz), today) + ' · ' + fTime(n.createdAt, tz);
  /** @param {any} n @param {any} body */
  const top = (n, body) => html`
    <span style="display: flex; align-items: baseline; justify-content: space-between; gap: 12px">
      <span class="ell" style="font-size: 15px; font-weight: 600">${n.title}</span>
      <span style="flex: none; font-size: 12px; color: var(--muted)">${when(n)}</span>
    </span>${body}`;
  /** @param {any} n */
  const border = (n) => 'border: 1px solid ' + (n.read ? 'var(--cardline)' : 'var(--accent-solid)');
  /** @param {any} n */
  const card = (n) => {
    if (n.entries) {
      return html`<div key=${n.id} style=${CARD + '; ' + border(n)}>
        ${top(n, null)}
        <div style="display: flex; flex-direction: column; margin: 2px -6px 0">
          ${n.entries.map((/** @type {any} */ e) => html`<button type="button" class="press" onClick=${() => app.openShow({ id: e.show, name: e.name })}
            style="-webkit-touch-callout: none; display: flex; flex-direction: column; gap: 2px; padding: 8px 6px; border: 0; border-radius: 10px; background: transparent; text-align: left; font: inherit; color: var(--fg); cursor: pointer">
            <span class="ell" style="font-size: 14px">${e.name}</span>
            <span style="font-size: 13px; color: var(--muted)">${[cap(fDay(e.day, today)), e.premiere ? 'reprise' : '', e.finale ? 'fin de saison' : '',
              e.count > 1 ? plural(e.count, 'épisode', 'épisodes') : ''].filter(Boolean).join(' · ')}</span>
          </button>`)}
        </div>
      </div>`;
    }
    const body = html`<span style="font-size: 13px; line-height: 1.4; color: var(--muted)">${n.body}</span>`;
    const o = n.open;
    // Sans épisode (entrée reprise de l'ancienne trace) : fiche de la série.
    const go = o ? () => app.openEp({ id: o.show, name: o.name }, { id: o.ep, season: o.season, number: o.number })
      : n.show ? () => app.openShow({ id: n.show, name: n.title }) : null;
    if (!go) return html`<div key=${n.id} style=${CARD + '; ' + border(n)}>${top(n, body)}</div>`;
    return html`<button type="button" key=${n.id} class="press" style=${CARD + '; ' + border(n) + '; cursor: pointer'} onClick=${go}>${top(n, body)}</button>`;
  };
  return html`
    <div class="screen">
      ${navHeader(() => app.back(), [], 'Notifications', true)}
      <div class="scroll body" style="gap: 10px; padding-top: 16px">
        ${items ? (items.length ? items.map(card) : html`<p class="note">Aucune notification ces 60 derniers jours</p>`)
          : st.errs.notifs ? loadError(() => app.loadNotifs()) : null}
      </div>
    </div>`;
}
