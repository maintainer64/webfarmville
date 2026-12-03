import type { Express, Request, Response } from 'express';
import * as oidc from 'openid-client';
import { createSession, rateLimit, readCookie, requireAuth, sessionUser, setSessionCookie } from './auth';
import { tx, type DB } from './db';
import { HttpError } from './errors';
import { userByName } from './repo';

const ATTEMPT_COOKIE = 'farm_oidc';
const ROUTE = '/api/auth/oidc';
const ATTEMPT_MS = 10 * 60_000;
const YANDEX_ISSUER = 'https://oauth.yandex.ru';

interface Identity {
  iss: string;
  sub: string;
  preferred_username?: string;
}

export interface OpenIdOptions {
  origin: string;
  label: string;
  only?: boolean;
  discover: () => Promise<oidc.Configuration>;
  oauthProfile?: (accessToken: string) => Promise<Identity>;
}

export function openIdFromEnv(env: NodeJS.ProcessEnv): OpenIdOptions | undefined {
  const { OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, FARM_PUBLIC_URL } = env;
  const provider = env.OIDC_PROVIDER || 'oidc';
  const mode = env.FARM_AUTH_MODE || 'mixed';
  if (provider !== 'oidc' && provider !== 'yandex') throw new Error('OIDC_PROVIDER must be oidc or yandex');
  if (mode !== 'mixed' && mode !== 'federated') throw new Error('FARM_AUTH_MODE must be mixed or federated');
  const only = mode === 'federated';
  if (!only && provider === 'oidc' && !OIDC_ISSUER && !OIDC_CLIENT_ID && !OIDC_CLIENT_SECRET) return;
  if (!OIDC_CLIENT_ID || !OIDC_CLIENT_SECRET || !FARM_PUBLIC_URL || (provider === 'oidc' && !OIDC_ISSUER))
    throw new Error('Federated sign-in requires a client ID, client secret, public URL and an issuer for OpenID Connect');
  const issuer = new URL(provider === 'yandex' ? YANDEX_ISSUER : OIDC_ISSUER!);
  const publicUrl = new URL(FARM_PUBLIC_URL);
  if (issuer.protocol !== 'https:' || publicUrl.protocol !== 'https:' || issuer.username || issuer.password ||
    issuer.search || issuer.hash || publicUrl.href !== publicUrl.origin + '/')
    throw new Error('OIDC_ISSUER must use HTTPS and FARM_PUBLIC_URL must be an HTTPS origin');
  const authMethod = env.OIDC_TOKEN_AUTH || (provider === 'yandex' ? 'client_secret_post' : 'client_secret_basic');
  if (authMethod !== 'client_secret_basic' && authMethod !== 'client_secret_post')
    throw new Error('OIDC_TOKEN_AUTH must be client_secret_basic or client_secret_post');

  const clientAuth = authMethod === 'client_secret_basic' ? oidc.ClientSecretBasic() : oidc.ClientSecretPost();
  const common = { origin: publicUrl.origin, only };
  if (provider === 'yandex') {
    return {
      ...common,
      label: env.OIDC_LABEL?.trim() || 'Яндекс ID',
      discover: async () => {
        const config = new oidc.Configuration({
          issuer: YANDEX_ISSUER,
          authorization_endpoint: YANDEX_ISSUER + '/authorize',
          token_endpoint: YANDEX_ISSUER + '/token',
        }, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, clientAuth);
        config.timeout = 8;
        return config;
      },
      oauthProfile: async (accessToken) => {
        const response = await fetch('https://login.yandex.ru/info?format=json', {
          headers: { Authorization: 'OAuth ' + accessToken },
          redirect: 'error',
          signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) throw new Error('Could not load the Yandex ID profile');
        const profile = await response.json() as { client_id?: string; id?: string; login?: string };
        if (profile?.client_id !== OIDC_CLIENT_ID || typeof profile.id !== 'string' || !profile.id)
          throw new Error('Invalid Yandex ID profile');
        return { iss: YANDEX_ISSUER, sub: profile.id, preferred_username: profile.login };
      },
    };
  }
  return {
    ...common,
    label: env.OIDC_LABEL?.trim() || 'OpenID Connect',
    discover: () => oidc.discovery(issuer, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, clientAuth,
      { timeout: 8, execute: [oidc.enableNonRepudiationChecks] }),
  };
}

interface Attempt {
  state: string;
  nonce: string;
  verifier: string;
  user_id: number | null;
}

export function mountOpenId(
  app: Express,
  db: DB,
  options: OpenIdOptions,
  createAccount: (username: string, now: number) => number,
): void {
  let discovery: Promise<oidc.Configuration> | undefined;
  const configuration = () => discovery ??= options.discover().catch((error) => {
    discovery = undefined;
    throw error;
  });
  const redirectUri = new URL(ROUTE + '/callback', options.origin);
  const secure = redirectUri.protocol === 'https:';
  const cookie = { path: ROUTE, secure, httpOnly: true, sameSite: 'lax' as const };
  const limit = rateLimit(20, 60_000);

  async function begin(req: Request, res: Response, userId: number | null): Promise<URL> {
    const config = await configuration();
    const browserKey = oidc.randomState();
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const verifier = oidc.randomPKCECodeVerifier();
    const challenge = await oidc.calculatePKCECodeChallenge(verifier);
    const now = Date.now();
    db.prepare('DELETE FROM oidc_attempts WHERE expires_at <= ? OR browser_key = ?')
      .run(now, readCookie(req, ATTEMPT_COOKIE) ?? '');
    db.prepare('INSERT INTO oidc_attempts VALUES (?, ?, ?, ?, ?, ?)')
      .run(browserKey, state, nonce, verifier, userId, now + ATTEMPT_MS);
    res.cookie(ATTEMPT_COOKIE, browserKey, { ...cookie, maxAge: ATTEMPT_MS });
    return oidc.buildAuthorizationUrl(config, {
      redirect_uri: redirectUri.href,
      ...(options.oauthProfile ? { scope: 'login:info' } : { scope: 'openid profile', nonce }),
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
  }

  app.get(ROUTE + '/start', limit, async (req, res) => {
    try {
      res.redirect(303, (await begin(req, res, null)).href);
    } catch {
      res.redirect(303, '/?oidc=failed');
    }
  });

  app.post(ROUTE + '/link', limit, requireAuth(db), async (req, res) => {
    if (options.only) throw new HttpError(403, 'Account linking is unavailable');
    try {
      res.json({ url: (await begin(req, res, req.user!.id)).href });
    } catch {
      throw new HttpError(503, 'OpenID Connect is unavailable');
    }
  });

  app.get(ROUTE + '/callback', async (req, res) => {
    const key = readCookie(req, ATTEMPT_COOKIE);
    const callback = new URL(redirectUri);
    callback.search = req.originalUrl.split('?').slice(1).join('?');
    const state = callback.searchParams.get('state');
    const attempt = key && state
      ? db.prepare('DELETE FROM oidc_attempts WHERE browser_key = ? AND state = ? AND expires_at > ? RETURNING state, nonce, verifier, user_id')
        .get(key, state, Date.now()) as Attempt | undefined
      : undefined;
    if (!attempt) return res.redirect(303, '/?oidc=failed');
    res.clearCookie(ATTEMPT_COOKIE, cookie);
    if (attempt.user_id !== null && (options.only || sessionUser(db, req)?.id !== attempt.user_id))
      return res.redirect(303, '/?oidc=failed');

    try {
      const config = await configuration();
      const tokens = await oidc.authorizationCodeGrant(config, callback, {
        expectedState: attempt.state,
        pkceCodeVerifier: attempt.verifier,
        ...(options.oauthProfile ? {} : { expectedNonce: attempt.nonce, idTokenExpected: true }),
      });
      const claims = options.oauthProfile ? await options.oauthProfile(tokens.access_token) : tokens.claims();
      if (!claims?.sub) return res.redirect(303, '/?oidc=failed');
      const now = Date.now();
      const token = tx(db, () => {
        const identity = db.prepare('SELECT user_id FROM oidc_identities WHERE issuer = ? AND subject = ?')
          .get(claims.iss, claims.sub) as { user_id: number } | undefined;
        if (identity && attempt.user_id !== null && identity.user_id !== attempt.user_id)
          throw new HttpError(409, 'OpenID account is already connected');

        let userId = identity?.user_id ?? attempt.user_id;
        if (userId === null) {
          const preferred = typeof claims.preferred_username === 'string' ? claims.preferred_username : '';
          let username = /^[a-zA-Z0-9_]{3,16}$/.test(preferred) ? preferred : '';
          while (!username || userByName(db, username))
            username = 'farm_' + oidc.randomState().replace(/[-_]/g, '').slice(0, 10);
          userId = createAccount(username, now);
        }
        if (!identity)
          db.prepare('INSERT INTO oidc_identities VALUES (?, ?, ?)').run(claims.iss, claims.sub, userId);
        return createSession(db, userId, now, true);
      });
      setSessionCookie(res, token, secure);
      return res.redirect(303, '/');
    } catch {
      return res.redirect(303, '/?oidc=failed');
    }
  });
}
