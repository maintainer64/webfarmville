import type { Express, Request, Response } from 'express';
import * as oidc from 'openid-client';
import { USERNAME_RE, createSession, rateLimit, readCookie, setSessionCookie } from './auth';
import { tx, type DB } from './db';
import { defaultFarmName, loadFarm, saveFarm, userByName } from './repo';

const ATTEMPT_COOKIE = 'farm_oidc';
const ROUTE = '/api/auth/oidc';
const ATTEMPT_MS = 10 * 60_000;
const YANDEX_ISSUER = 'https://oauth.yandex.ru';

interface Identity {
  iss: string;
  sub: string;
  preferred_username?: string;
  given_name?: string;
  name?: string;
}

export interface OpenIdOptions {
  origin: string;
  label: string;
  discover: () => Promise<oidc.Configuration>;
  oauthProfile?: (accessToken: string) => Promise<Identity>;
}

export function openIdFromEnv(env: NodeJS.ProcessEnv): OpenIdOptions | undefined {
  const { OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, FARM_PUBLIC_URL } = env;
  const provider = env.OIDC_PROVIDER || 'oidc';
  if (provider !== 'oidc' && provider !== 'yandex') throw new Error('OIDC_PROVIDER must be oidc or yandex');
  if (provider === 'oidc' && !OIDC_ISSUER && !OIDC_CLIENT_ID && !OIDC_CLIENT_SECRET) return;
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
  const common = { origin: publicUrl.origin };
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
        const profile = await response.json() as {
          client_id?: string; id?: string; login?: string; first_name?: string; display_name?: string;
        };
        if (profile?.client_id !== OIDC_CLIENT_ID || typeof profile.id !== 'string' || !profile.id)
          throw new Error('Invalid Yandex ID profile');
        return {
          iss: YANDEX_ISSUER, sub: profile.id, preferred_username: profile.login,
          given_name: profile.first_name, name: profile.display_name,
        };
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
}

export function mountOpenId(
  app: Express,
  db: DB,
  options: OpenIdOptions,
  createAccount: (username: string, displayName: string | null, now: number) => number,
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

  async function begin(req: Request, res: Response): Promise<URL> {
    const config = await configuration();
    const browserKey = oidc.randomState();
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const verifier = oidc.randomPKCECodeVerifier();
    const challenge = await oidc.calculatePKCECodeChallenge(verifier);
    const now = Date.now();
    db.prepare('DELETE FROM oidc_attempts WHERE expires_at <= ? OR browser_key = ?')
      .run(now, readCookie(req, ATTEMPT_COOKIE) ?? '');
    db.prepare('INSERT INTO oidc_attempts (browser_key, state, nonce, verifier, expires_at) VALUES (?, ?, ?, ?, ?)')
      .run(browserKey, state, nonce, verifier, now + ATTEMPT_MS);
    res.cookie(ATTEMPT_COOKIE, browserKey, { ...cookie, maxAge: ATTEMPT_MS });
    return oidc.buildAuthorizationUrl(config, {
      redirect_uri: redirectUri.href,
      // Yandex applies the permissions configured on the OAuth application when scope is omitted.
      ...(options.oauthProfile ? {} : { scope: 'openid profile', nonce }),
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
  }

  app.get(ROUTE + '/start', limit, async (req, res) => {
    try {
      res.redirect(303, (await begin(req, res)).href);
    } catch {
      res.redirect(303, '/?oidc=failed');
    }
  });

  app.get(ROUTE + '/callback', async (req, res) => {
    const key = readCookie(req, ATTEMPT_COOKIE);
    const callback = new URL(redirectUri);
    callback.search = req.originalUrl.split('?').slice(1).join('?');
    const state = callback.searchParams.get('state');
    const attempt = key && state
      ? db.prepare(`DELETE FROM oidc_attempts WHERE browser_key = ? AND state = ? AND expires_at > ? AND user_id IS NULL
        RETURNING state, nonce, verifier`)
        .get(key, state, Date.now()) as Attempt | undefined
      : undefined;
    if (!attempt) return res.redirect(303, '/?oidc=failed');
    res.clearCookie(ATTEMPT_COOKIE, cookie);

    try {
      const config = await configuration();
      const tokens = await oidc.authorizationCodeGrant(config, callback, {
        expectedState: attempt.state,
        pkceCodeVerifier: attempt.verifier,
        ...(options.oauthProfile ? {} : { expectedNonce: attempt.nonce, idTokenExpected: true }),
      });
      const claims: Identity | undefined = options.oauthProfile ? await options.oauthProfile(tokens.access_token) : tokens.claims();
      if (!claims?.sub) return res.redirect(303, '/?oidc=failed');
      const displayName = [claims.given_name, claims.name]
        .map((name) => typeof name === 'string' ? name.trim().replace(/\s+/g, ' ').slice(0, 40) : '')
        .find(Boolean) || null;
      const now = Date.now();
      const token = tx(db, () => {
        const existing = db.prepare(`SELECT users.id, users.username FROM oidc_identities
          JOIN users ON users.id = oidc_identities.user_id WHERE issuer = ? AND subject = ?`)
          .get(claims.iss, claims.sub) as { id: number; username: string } | undefined;
        if (existing) {
          if (displayName) db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(displayName, existing.id);
          const { state: farm } = loadFarm(db, existing.id);
          if (farm.name === `${existing.username}'s Farm`) {
            farm.name = defaultFarmName(displayName);
            saveFarm(db, existing.id, farm, now);
          }
          return createSession(db, existing.id, now);
        }
        const preferred = typeof claims.preferred_username === 'string' ? claims.preferred_username : '';
        let username = USERNAME_RE.test(preferred) ? preferred : '';
        while (!username || userByName(db, username))
          username = 'farm_' + oidc.randomState().replace(/[-_]/g, '').slice(0, 10);
        const userId = createAccount(username, displayName, now);
        db.prepare('INSERT INTO oidc_identities VALUES (?, ?, ?)').run(claims.iss, claims.sub, userId);
        return createSession(db, userId, now);
      });
      setSessionCookie(res, token, secure);
      return res.redirect(303, '/');
    } catch {
      return res.redirect(303, '/?oidc=failed');
    }
  });
}
