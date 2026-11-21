import type { NotifContent, NotifTarget, WeekEntry } from '../domain/notifications.ts';
import { countUnreadNotifications, listNotifications, markNotificationRead, markNotificationsRead } from '../infra/repos.ts';
import { type Ctx, nowIso } from './context.ts';

// Historique des notifications du compte (page Notifications, cloche de « En cours »). Lu / non lu : par compte.

export type NotificationItem = {
  id: number; kind: 'episodes' | 'week'; createdAt: string; title: string; body: string; read: boolean;
  show: number | null;               // sorties : série (seule cible des entrées reprises de l'ancienne trace, sans épisode)
  open: NotifTarget | null;          // sorties : fiche de l'épisode
  entries: WeekEntry[] | null;       // « Cette semaine » : liste complète (la notification est tronquée)
};

// État lu tel qu'il est au moment de la lecture : la page le garde affiché jusqu'à ce qu'on la quitte.
export function notifications(ctx: Ctx): { items: NotificationItem[] } {
  return {
    items: listNotifications(ctx.db, ctx.user.id).map((n) => {
      const data = JSON.parse(n.data) as NotifContent['data'];
      return {
        id: n.id, kind: n.kind, createdAt: n.createdAt, title: n.title, body: n.body, read: n.readAt !== null,
        show: n.showId, open: data.open ?? null, entries: data.entries ?? null,
      };
    }),
  };
}

export const unreadCount = (ctx: Ctx): { count: number } => ({ count: countUnreadNotifications(ctx.db, ctx.user.id) });

// Page ouverte : tout ce qu'elle affiche (id ≤ upTo) devient lu. Idempotent.
export function markAllRead(ctx: Ctx, upTo: number): void {
  markNotificationsRead(ctx.db, ctx.user.id, upTo, nowIso(ctx));
}

// Notification touchée sur l'appareil. Idempotent ; une entrée inconnue ou d'un autre compte ne change rien.
export function markRead(ctx: Ctx, id: number): void {
  markNotificationRead(ctx.db, ctx.user.id, id, nowIso(ctx));
}
