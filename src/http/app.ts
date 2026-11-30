import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { etag } from 'hono/etag';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { serveStatic } from '@hono/node-server/serve-static';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Db } from '../db/index.ts';
import type { Catalog, Push } from '../ports.ts';
import { HashBusyError } from '../infra/secrets.ts';
import { AppError, UpstreamError } from '../usecases/context.ts';
import { createApi } from './api.ts';
import { type AuthEnv, type Limits, createAuthRoutes, sessionMiddleware } from './auth.ts';
import { FailureLimiter, TooManyAttemptsError, clientIp, loginLimits } from './rate-limit.ts';
import { MAX_BODY_BYTES, MAX_IMPORT_BYTES } from './validate.ts';

export const PUBLIC_DIR = join(import.meta.dirname, '..', '..', 'public');

// catalog absent : les lectures en cache marchent, tout appel TMDB répond 502.
// siteUrl : origine publique (liens envoyés, contrôle d'Origin) ; en https, cookie Secure. production : cookie Secure, Origin comparé à siteUrl seul.
// trustProxy : l'adresse du client est lue dans X-Forwarded-For (derrière Caddy).
// securityLog : une ligne par refus d'authentification ou blocage (défaut console.warn).
export type AppDeps = {
  db: Db; catalog?: Catalog; push?: Push; now?: () => Date; siteUrl?: string; production?: boolean; trustProxy?: boolean; limits?: Limits;
  securityLog?: (line: string) => void;
};

const STATUS: Record<string, ContentfulStatusCode> = {
  unauthorized: 401,
  invalid_credentials: 401,
  forbidden: 403,
  wrong_password: 403,
  invalid_input: 400,
  json_required: 400,
  invalid_json: 400,
  not_found: 404,
  invite_invalid: 404,
  reset_invalid: 404,
  not_aired: 409,
  username_taken: 409,
  invite_used: 409,
  is_admin: 409,
  last_admin: 409,
  too_many_attempts: 429,
  import_busy: 409,
  push_unavailable: 503,
  catalog_unavailable: 502,
};

const noCatalog = (): Promise<never> => Promise.reject(new UpstreamError('catalogue non configuré'));
const unavailableCatalog: Catalog = {
  ensureShow: noCatalog, refreshShow: noCatalog, ensureProviders: noCatalog, regions: noCatalog, searchShows: noCatalog, findShowByTvdb: noCatalog, findEpisodeByTvdb: noCatalog,
};

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// Refus journalisés : mauvais identifiants ou mot de passe, code d'invitation ou lien de réinitialisation invalide, blocage.
const SECURITY_CODES = new Set(['invalid_credentials', 'wrong_password', 'invite_invalid', 'reset_invalid', 'too_many_attempts']);
// Code d'invitation et jeton de réinitialisation, présents dans le chemin des routes GET correspondantes.
const maskSecret = (path: string) => path.replace(/^(\/api\/auth\/(?:invite|reset))\/[^/]+/, '$1/***');

// En-têtes de sécurité propres à l'appli, sur toutes les réponses. Le reverse proxy ne garde que le transport (HTTPS, HSTS).
// CSP : scripts tous externes ; styles inline (attributs style des vues) ; affiches et logos servis par TMDB.
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https://image.tmdb.org; connect-src 'self'; font-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
};
// Valeur par défaut seulement : les pages à secret posent no-referrer.
const DEFAULT_REFERRER_POLICY = 'strict-origin-when-cross-origin';

// Pages dont l'adresse contient un secret (code d'invitation, jeton de réinitialisation) : servies par le front.
const SECRET_PAGES = ['/invitation/:code', '/reinitialisation/:token'];

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  const api = new Hono<AuthEnv>();
  const now = deps.now ?? (() => new Date());
  const siteUrl = new URL(deps.siteUrl ?? 'http://localhost:3000').origin;
  const production = deps.production ?? false;
  const securityLog = deps.securityLog ?? console.warn;
  const secureCookie = production || siteUrl.startsWith('https:');
  const auth = {
    db: deps.db,
    now,
    secureCookie,
    trustProxy: deps.trustProxy ?? false,
    limits: deps.limits ?? { ...loginLimits(), tokenIp: new FailureLimiter() },
  };

  app.use('*', async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) c.header(name, value);
    if (!c.res.headers.has('Referrer-Policy')) c.header('Referrer-Policy', DEFAULT_REFERRER_POLICY);
  });

  // CSRF : une écriture venant d'une autre origine est refusée (en plus du JSON obligatoire et de SameSite=Lax).
  // Sans en-tête Origin (client hors navigateur), la requête passe : elle ne porte pas de cookie à l'insu de l'utilisateur.
  const originAllowed = (origin: string, c: Context) => {
    if (origin === siteUrl) return true;
    if (production) return false;
    try {
      return new URL(origin).host === new URL(c.req.url).host;
    } catch {
      return false;
    }
  };
  api.use('*', async (c, next) => {
    const origin = c.req.header('origin');
    if (UNSAFE_METHODS.has(c.req.method) && origin !== undefined && !originAllowed(origin, c)) {
      return c.json({ error: 'bad_origin' }, 403);
    }
    await next();
  });
  // Refusé avant lecture complète : un corps énorme ne doit pas remplir la RAM du conteneur.
  const tooLarge = (c: Context) => c.json({ error: 'payload_too_large' }, 413);
  const smallBody = bodyLimit({ maxSize: MAX_BODY_BYTES, onError: tooLarge });
  const importBody = bodyLimit({ maxSize: MAX_IMPORT_BYTES, onError: tooLarge });
  api.use('*', (c, next) => (c.req.path.startsWith('/api/import') ? importBody : smallBody)(c, next));
  api.get('/health', (c) => {
    deps.db.prepare('SELECT 1').get();
    return c.json({ ok: true });
  });
  api.use('*', sessionMiddleware(auth));
  api.route('/auth', createAuthRoutes(auth));
  api.route('/', createApi({
    db: deps.db,
    catalog: deps.catalog ?? unavailableCatalog,
    push: deps.push,
    now,
    siteUrl,
    secureCookie,
    limits: auth.limits,
  }));

  app.route('/api', api);
  app.all('/api/*', (c) => c.json({ error: 'not_found' }, 404));

  // Pas de Referer vers les ressources tierces (images TMDB) ni de mise en cache : l'adresse contient un secret.
  for (const path of SECRET_PAGES) {
    app.get(path, async (c) => {
      c.header('Referrer-Policy', 'no-referrer');
      c.header('Cache-Control', 'no-store');
      return c.html(await readFile(join(PUBLIC_DIR, 'index.html'), 'utf8'));
    });
  }
  // Fichiers statiques revalidés à chaque chargement (304 via ETag si inchangés) : sans Cache-Control, le navigateur
  // garde les modules JS selon sa propre heuristique et une mise à jour reste invisible après actualisation.
  app.use('/*', etag(), async (c, next) => {
    await next();
    if (c.res.ok) c.header('Cache-Control', 'no-cache');
  }, serveStatic({ root: PUBLIC_DIR }));

  app.onError((thrown, c) => {
    // File de calculs scrypt pleine : même réponse qu'une limitation, à retenter tout de suite.
    const err = thrown instanceof HashBusyError ? new TooManyAttemptsError(1) : thrown;
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    if (err instanceof AppError) {
      const status = STATUS[err.code] ?? 500;
      if (status >= 500) console.error(err.message);
      if (SECURITY_CODES.has(err.code)) securityLog(`sécurité : ${err.code} ${c.req.method} ${maskSecret(c.req.path)} depuis ${clientIp(c, auth.trustProxy)}`);
      if (err instanceof TooManyAttemptsError) c.header('Retry-After', String(err.retryAfter));
      return c.json({ error: err.code, ...err.details }, status);
    }
    console.error(err);
    return c.json({ error: 'internal' }, 500);
  });
  return app;
}
