// Service worker : notifications push uniquement. Aucun cache : l'appli reste servie par le réseau.
// Contenu reçu (src/domain/notifications.ts) : { id, title, body, tag, open } ; id = entrée de l'historique (null : test),
// open = { show, name, season, number, ep } (fiche de l'épisode), { upcoming: true } (« À venir ») ou null.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let p = {};
  try { p = event.data ? event.data.json() : {}; } catch { /* contenu illisible : notification générique */ }
  event.waitUntil((async () => {
    await self.registration.showNotification(p.title || 'Nouvel épisode', {
      body: p.body || '',
      tag: p.tag,
      lang: 'fr',
      icon: '/icons/icon-192.png',
      badge: '/icons/badge-96.png',
      data: { id: typeof p.id === 'number' ? p.id : null, open: p.open || null },
    });
    // Appli ouverte : la cloche se met à jour.
    if (typeof p.id === 'number') for (const w of await self.clients.matchAll({ type: 'window' })) w.postMessage({ type: 'notif' });
  })());
});

// Toucher : appli déjà ouverte → mise au premier plan, elle reçoit la notification touchée ; sinon ouverture sur /?notif=…
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const id = typeof data.id === 'number' ? data.id : null;
  const open = data.open || null;
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (wins.length) {
      const win = await wins[0].focus();
      (win || wins[0]).postMessage({ type: 'open-notif', id, open });
      return;
    }
    const q = new URLSearchParams();
    if (id !== null) q.set('notif', String(id));
    if (open && open.upcoming) q.set('upcoming', '1');
    else if (open) for (const k of ['show', 'name', 'season', 'number', 'ep']) q.set(k, String(open[k]));
    const s = q.toString();
    await self.clients.openWindow(s ? '/?' + s : '/');
  })());
});

// Abonnement renouvelé par le navigateur (Firefox) : réenregistré auprès du serveur. Les autres le sont à l'ouverture de l'appli.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    const res = await fetch('/api/push/key', { credentials: 'same-origin' });
    if (!res.ok) return;
    const { publicKey } = await res.json();
    const raw = atob(publicKey.replace(/-/g, '+').replace(/_/g, '/'));
    const sub = await self.registration.pushManager.subscribe({
      userVisibleOnly: true, applicationServerKey: Uint8Array.from(raw, (c) => c.charCodeAt(0)),
    });
    await fetch('/api/push/subscription', {
      method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(sub.toJSON()),
    });
  })());
});
