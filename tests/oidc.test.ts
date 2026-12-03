import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as oidc from 'openid-client';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { createApp } from '../server/src/app';
import { openDb } from '../server/src/db';

const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const key = { ...keys.publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'RS256', use: 'sig' };
const db = openDb(':memory:');
const clientId = 'farm-test';
let issuer: string;
let farm: string;
let farmServer: Server;
let provider: Server;
let expected: URLSearchParams;
let subject = 'subject-1';

const urlOf = (server: Server) => 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
const listen = (server: Server) => new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const encoding = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const cookie = (response: Response, name: string) => response.headers.getSetCookie()
  .find((value) => value.startsWith(name + '='))!.split(';')[0];
const request = (route: string, options: RequestInit = {}) => fetch(farm + route, { ...options, redirect: 'manual' });
const post = (route: string, body: object, cookies?: string) => request(route, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(cookies ? { Cookie: cookies } : {}) },
  body: JSON.stringify(body),
});

beforeAll(async () => {
  provider = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/keys') return void res.end(JSON.stringify({ keys: [key] }));
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const form = new URLSearchParams(Buffer.concat(chunks).toString());
    const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
    if (req.url !== '/token' || form.get('code') !== 'test-code' || challenge !== expected.get('code_challenge')) {
      res.statusCode = 400;
      return void res.end(JSON.stringify({ error: 'invalid_grant' }));
    }
    const iat = Math.floor(Date.now() / 1000);
    const header = encoding({ alg: 'RS256', kid: 'test' });
    const payload = encoding({
      iss: issuer, aud: clientId, sub: subject, preferred_username: 'test_farmer',
      nonce: expected.get('nonce'), iat, exp: iat + 300,
    });
    const unsigned = header + '.' + payload;
    const signature = sign('RSA-SHA256', Buffer.from(unsigned), keys.privateKey).toString('base64url');
    res.end(JSON.stringify({ token_type: 'Bearer', access_token: 'test', id_token: unsigned + '.' + signature }));
  });
  await listen(provider);
  issuer = urlOf(provider);
  const config = new oidc.Configuration({
    issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
    jwks_uri: issuer + '/keys', id_token_signing_alg_values_supported: ['RS256'],
  }, clientId, 'test-secret');
  oidc.allowInsecureRequests(config);
  oidc.enableNonRepudiationChecks(config);
  farmServer = createServer();
  await listen(farmServer);
  farm = urlOf(farmServer);
  farmServer.on('request', createApp(db, { openId: { origin: farm, label: 'Demo ID', discover: async () => config } }));
});

afterAll(async () => {
  for (const server of [farmServer, provider])
    if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
});

test('OpenID checks state, restores the same farm and can link an existing account', async () => {
  const start = await request('/api/auth/oidc/start');
  expected = new URL(start.headers.get('location')!).searchParams;
  const attempt = cookie(start, 'farm_oidc');
  const callback = '/api/auth/oidc/callback?code=test-code&state=';
  const finish = (cookies: string, state = expected.get('state')!) =>
    request(callback + state, { headers: { Cookie: cookies } });
  expect(expected.get('code_challenge_method')).toBe('S256');
  expect((await finish(attempt, 'wrong-state')).headers.get('location')).toBe('/?oidc=failed');
  const entered = await finish(attempt);
  expect(entered.headers.get('location')).toBe('/');
  expect((await finish(attempt)).headers.get('location')).toBe('/?oidc=failed');
  const session = cookie(entered, 'farm_session');
  await post('/api/actions', { actions: [{ type: 'rename', name: 'Моя ферма', t: Date.now() }] }, session);
  await post('/api/auth/logout', {}, session);
  expect((await request('/api/me', { headers: { Cookie: session } })).status).toBe(401);

  const again = await request('/api/auth/oidc/start');
  expected = new URL(again.headers.get('location')!).searchParams;
  const reentered = await finish(cookie(again, 'farm_oidc'));
  const me = await request('/api/me', { headers: { Cookie: cookie(reentered, 'farm_session') } });
  expect((await me.json()).state.name).toBe('Моя ферма');

  const registered = await post('/api/auth/register', { username: 'already_here', password: 'some-password' });
  const existing = cookie(registered, 'farm_session');
  const cannotLink = await post('/api/auth/oidc/link', {}, existing);
  expected = new URL((await cannotLink.json()).url).searchParams;
  expect((await finish(cookie(cannotLink, 'farm_oidc') + '; ' + existing)).headers.get('location')).toBe('/?oidc=failed');

  subject = 'existing-user-subject';
  const link = await post('/api/auth/oidc/link', {}, existing);
  expected = new URL((await link.json()).url).searchParams;
  const linked = await finish(cookie(link, 'farm_oidc') + '; ' + existing);
  expect(linked.headers.get('location')).toBe('/');
  const next = await request('/api/me', { headers: { Cookie: cookie(linked, 'farm_session') } });
  expect((await next.json()).user.username).toBe('already_here');
});
