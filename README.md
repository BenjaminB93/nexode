# Nexode

Suivi de séries perso, dans l'esprit de TV Showtime. Node 26 (TypeScript exécuté tel quel, sans build), Hono, SQLite (`node:sqlite`), front statique dans `public/`. Données des séries : TMDB.

## En local

```sh
npm ci
cp .env.example .env          # puis renseigner TMDB_READ_TOKEN
npm run dev                   # http://localhost:3000, redémarre à chaque modification
node --env-file-if-exists=.env src/cli/create-admin.ts camille
```

`create-admin` affiche un lien à usage unique pour choisir le mot de passe. Tests : `npm test` ; types : `npm run typecheck`.

**Depuis le téléphone** (même réseau) : `HOST=0.0.0.0` et `SITE_URL=http://<IP du PC>:3000` dans `.env` (sinon les liens d'invitation et de réinitialisation pointent vers `localhost`), relancer `npm run dev`, ouvrir `http://<IP du PC>:3000`. Le pare-feu Windows doit autoriser Node sur le réseau privé.

## Déployer sur le Raspberry Pi

Le compose ne contient que l'appli, qui n'ouvre aucun port. Elle attend un **reverse proxy HTTPS** séparé (Caddy, par exemple), seul joignable depuis Internet, qui partage avec elle le réseau Docker externe `nexode_edge` et la joint sur `nexode:3000`. Le proxy obtient le certificat (Let's Encrypt), redirige `http://` vers `https://`, pose HSTS et doit être le **seul** proxy devant l'appli : avec `TRUST_PROXY=1`, l'adresse du client est lue dans la dernière entrée de `X-Forwarded-For`. Les autres en-têtes de sécurité (CSP, nosniff, Referrer-Policy, Permissions-Policy) sont posés par l'appli. Avec Caddy :

```caddy
nexode.exemple.fr {
	encode zstd gzip
	header Strict-Transport-Security "max-age=31536000"
	reverse_proxy nexode:3000
}
```

Prérequis :

- Docker et le plugin compose sur le Pi (`sudo docker compose version` répond).
- Raspberry Pi OS désactive les limites mémoire des conteneurs (`cgroup_disable=memory`) : ajouter ` cgroup_enable=memory` à la fin de l'unique ligne de `/boot/firmware/cmdline.txt` puis redémarrer, sinon `mem_limit` est ignoré (avertissement au `sudo docker compose up`). Un conteneur créé avant doit être recréé (`--force-recreate`).
- Le reverse proxy en place, et le réseau créé : `sudo docker network create nexode_edge`.
- Le nom de domaine (ex. `nexode.exemple.fr`) pointe vers l'adresse publique de la box, qui redirige les ports 80 et 443 vers le proxy.

Le code arrive sur le Pi par `git push` depuis le PC : `~/nexode` sur le Pi est un dépôt git dont les fichiers suivent chaque push (`updateInstead`). Le Pi n'accède à aucun dépôt distant ; `.env` et `data/`, ignorés par git, ne sont jamais touchés par un push.

Première installation :

```sh
# Sur le Pi
git init -b main ~/nexode && cd ~/nexode
git config receive.denyCurrentBranch updateInstead

# Sur le PC
git remote add pi <utilisateur>@<IP du Pi>:nexode
git push pi main

# Sur le Pi, dans ~/nexode
mkdir data && sudo chown 1000:1000 data     # le conteneur tourne en utilisateur node (uid 1000)
cp .env.example .env && chmod 600 .env
nano .env                                   # SITE_DOMAIN=nexode.exemple.fr et TMDB_READ_TOKEN=…
sudo docker compose up -d --build
sudo docker compose ps                           # nexode doit passer à « healthy »
sudo docker compose exec nexode node src/cli/create-admin.ts camille
```

`SITE_URL` est déduit de `SITE_DOMAIN` (`https://…`) ; `HOST`, `PORT`, `DB_PATH`, `NODE_ENV` et `TRUST_PROXY` sont imposés par `docker-compose.yml`.

## Mettre à jour

Depuis le PC, après commit :

```sh
git push pi main
ssh -t <utilisateur>@<IP du Pi> "cd nexode && sudo docker compose up -d --build"
```

Le push est refusé si un fichier suivi a été modifié directement sur le Pi (rien n'est écrasé).

Les migrations de la base s'appliquent au démarrage.

## Notifications

Web Push : le serveur s'identifie auprès des services push (Google, Apple, Mozilla, Microsoft) par une paire de clés **VAPID**. À générer une seule fois (en changer désabonne tous les appareils) :

```sh
node src/cli/vapid-keys.ts        # sur le PC ; copier les deux lignes dans le .env du Pi, puis sudo docker compose up -d
```

Sans ces clés, rien n'est envoyé (Profil l'indique), mais l'historique des notifications (cloche de « En cours ») est tenu. Elles exigent le HTTPS : en local, seul `localhost` fonctionne (navigateur du PC). Sur iPhone (iOS 16.4 et plus), l'appli doit être ajoutée à l'écran d'accueil (Partager › Sur l'écran d'accueil), sinon Safari ne propose pas les notifications.

Envoi : chaque heure pile, pour chaque compte, dans son fuseau. Une fois l'heure choisie passée, une notification par série suivie (hors De côté) ayant un épisode non vu qui sort ce jour-là, une seule fois par série et par jour. Le jour et l'heure choisis pour « Cette semaine » (dimanche 9 h par défaut), un résumé des sorties des 7 jours suivants, rien si la semaine est vide. Tout est gardé 60 jours dans l'historique du compte ; un envoi qui échoue est réessayé dans la journée. Les journaux (`sudo docker compose logs nexode`) résument chaque envoi. Les anciennes images s'accumulent : `sudo docker image prune -f` de temps en temps.

## Sauvegarder

```sh
sudo docker compose exec nexode node src/cli/backup.ts
```

Copie cohérente de la base, même pendant que l'appli tourne, dans `data/sauvegardes/app-<date UTC>.sqlite`. Elle reste sur le Pi : la copier ailleurs, par exemple depuis le PC :

```sh
scp <utilisateur>@<IP du Pi>:nexode/data/sauvegardes/app-2026-11-14_153012Z.sqlite .
```

Restaurer : `sudo docker compose stop nexode`, remplacer `data/app.sqlite` par la sauvegarde (propriétaire 1000:1000), **supprimer** `data/app.sqlite-wal` et `data/app.sqlite-shm`, puis `sudo docker compose start nexode`.

## Journaux

```sh
sudo docker compose logs -f nexode
```

Le conteneur écrit dans journald, qui borne lui-même la taille. Lecture sans sudo pour un membre du groupe `adm` : `journalctl CONTAINER_NAME=nexode-nexode-1 -o cat` (nom du conteneur : `sudo docker compose ps`).

Chaque refus d'authentification donne une ligne « sécurité : <code> <méthode> <chemin> depuis <adresse> » : mauvais identifiants (`invalid_credentials`), mauvais mot de passe à la suppression du compte (`wrong_password`), code d'invitation ou lien de réinitialisation invalide (`invite_invalid`, `reset_invalid`, secret du chemin masqué), tentative bloquée par la limitation (`too_many_attempts`). Le nom d'utilisateur tenté n'est pas journalisé. Pour les isoler : `sudo docker compose logs nexode | grep "sécurité :"`.

Chaque nuit à 4 h 30 (heure de Paris), l'appli met à jour depuis TMDB les séries suivies ou de côté et purge les sessions expirées ; une ligne « maintenance : … » apparaît dans les journaux. Pour la lancer tout de suite : `sudo docker compose exec nexode node src/cli/refresh.ts`.

## Versions

Numérotation SemVer, dans `package.json` (affichée dans Profil › À propos et au démarrage dans les journaux). Pour publier une version : changer `version` dans `package.json` et `package-lock.json`, commit « Version x.y.z », puis `git tag -a vx.y.z -m "Version x.y.z"` et `git push pi main --follow-tags`.

## Licence

[GNU AGPL-3.0 ou ultérieure](LICENSE). Une version modifiée mise à disposition d'autres personnes doit leur donner accès à son code source.
