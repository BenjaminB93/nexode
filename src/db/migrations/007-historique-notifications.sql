-- Historique des notifications, résumé « Cette semaine », fins de saison.

-- Fin de saison marquée par TMDB (episode_type = 'finale'). Renseignée au rafraîchissement suivant de chaque série.
ALTER TABLE episodes ADD COLUMN finale INTEGER NOT NULL DEFAULT 0 CHECK (finale IN (0, 1));

-- Réglages du compte. Sorties : interrupteur (heure = notif_hour). « Cette semaine » : interrupteur, jour (0 = dimanche … 6), heure.
ALTER TABLE users ADD COLUMN notif_new_on INTEGER NOT NULL DEFAULT 1 CHECK (notif_new_on IN (0, 1));
ALTER TABLE users ADD COLUMN week_on      INTEGER NOT NULL DEFAULT 1 CHECK (week_on IN (0, 1));
ALTER TABLE users ADD COLUMN week_day     INTEGER NOT NULL DEFAULT 0 CHECK (week_day BETWEEN 0 AND 6);
ALTER TABLE users ADD COLUMN week_hour    INTEGER NOT NULL DEFAULT 9 CHECK (week_hour BETWEEN 0 AND 23);

-- Une ligne = une notification du compte, enregistrée même sans appareil abonné (la page Notifications la montre).
-- kind 'episodes' : sorties d'une série un jour donné (show_id) ; 'week' : résumé « Cette semaine » (show_id NULL).
-- day : jour local de l'utilisateur à la création. data : JSON (cible de l'épisode, ou liste complète du résumé).
-- pushed_at : remise à au moins un appareil (NULL = à envoyer, réessayé le même jour). read_at : lue (par compte).
CREATE TABLE notifications (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT    NOT NULL CHECK (kind IN ('episodes', 'week')),
  day        TEXT    NOT NULL,
  show_id    INTEGER,
  title      TEXT    NOT NULL,
  body       TEXT    NOT NULL,
  data       TEXT    NOT NULL,
  created_at TEXT    NOT NULL,
  pushed_at  TEXT,
  read_at    TEXT
);
-- Une notification de sorties par série et par jour : jamais deux fois.
CREATE UNIQUE INDEX notifications_episodes ON notifications(user_id, day, show_id) WHERE kind = 'episodes';
CREATE INDEX notifications_user ON notifications(user_id, id);

-- Envois des derniers jours repris (déjà remis et lus) : pas de doublon le jour de la mise à jour.
INSERT INTO notifications (user_id, kind, day, show_id, title, body, data, created_at, pushed_at, read_at)
  SELECT n.user_id, 'episodes', n.day, n.show_id, coalesce(s.name, ''), 'Nouveaux épisodes', '{}', n.sent_at, n.sent_at, n.sent_at
  FROM notifications_sent n LEFT JOIN shows s ON s.id = n.show_id;
DROP TABLE notifications_sent;
