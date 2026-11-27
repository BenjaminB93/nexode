-- Diffuseurs d'origine TMDB (networks) : tableau JSON d'ids. Plateforme supposée d'une saison pas encore sortie
-- (src/domain/providers.ts). Renseigné au rafraîchissement suivant de chaque série.
ALTER TABLE shows ADD COLUMN networks TEXT NOT NULL DEFAULT '[]';
