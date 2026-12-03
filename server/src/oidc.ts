import type { Express, Request, Response } from 'express';
import * as oidc from 'openid-client';
import { createSession, rateLimit, readCookie, requireAuth, sessionUser, setSessionCookie } from './auth';
import { tx, type DB } from './db';
import { HttpError } from './errors';
import { userByName } from './repo';

const ATTEMPT_COOKIE = 'farm_oidc';
const ROUTE = '/api/auth/oidc';
const ATTEMPT_MS = 10 * 60_000;

export interface OpenIdOptions {
  origin: string;
  label: string;
  discover: () => Promise<oidc.Configuration>;
}

export function openIdFromEnv(env: NodeJS.ProcessEnv): OpenIdOptions | undefined {
  const { OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, FARM_PUBLIC_URL } = env;
  if (!OIDC_ISSUER && !OIDC_CLIENT_ID && !OIDC_CLIENT_SECRET) return;
  if (!OIDC_ISSUER || !OIDC_CLIENT_ID || !OIDC_CLIENT_SECRET || !FARM_PUBLIC_URL)
    throw new Error('OIDC requires OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET and FARM_PUBLIC_URL');
  const issuer = new URL(OIDC_ISSUER);
  const publicUrl = new URL(FARM_PUBLIC_URL);
  if (issuer.protocol !== 'https:' || publicUrl.protocol !== 'https:' || issuer.username || issuer.password ||
    issuer.search || issuer.hash || publicUrl.href !== publicUrl.origin + '/')
    throw new Error('OIDC_ISSUER must use HTTPS and FARM_PUBLIC_URL must be an HTTPS origin');
  const authMethod = env.OIDC_TOKEN_AUTH ?? 'client_secret_basic';
  if (authMethod !== 'client_secret_basic' && authMethod !== 'client_secret_post')
    throw new Error('OIDC_TOKEN_AUTH must be client_secret_basic or client_secret_post');

  return {
    origin: publicUrl.origin,
    label: env.OIDC_LABEL?.trim() || 'OpenID Connect',
    discover: () => oidc.discovery(issuer, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET,
      authMethod === 'client_secret_basic' ? oidc.ClientSecretBasic() : oidc.ClientSecretPost(),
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
      scope: 'openid profile',
      state,
      nonce,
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
    if (attempt.user_id !== null && sessionUser(db, req)?.id !== attempt.user_id)
      return res.redirect(303, '/?oidc=failed');

    try {
      const config = await configuration();
      const tokens = await oidc.authorizationCodeGrant(config, callback, {
        expectedState: attempt.state,
        expectedNonce: attempt.nonce,
        pkceCodeVerifier: attempt.verifier,
        idTokenExpected: true,
      });
      const claims = tokens.claims();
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
        return createSession(db, userId, now);
      });
      setSessionCookie(res, token, secure);
      return res.redirect(303, '/');
    } catch {
      return res.redirect(303, '/?oidc=failed');
    }
  });
}
