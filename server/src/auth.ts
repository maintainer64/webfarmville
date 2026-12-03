import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { DB } from './db';
import { HttpError } from './errors';
import { userById, type UserRow } from './repo';

const SESSION_DAYS = 60;
const SESSION_COOKIE = 'farm_session';
export const USERNAME_RE = /^[A-Za-z0-9_]{3,16}$/;

export function hashPassword(password: string, salt = randomBytes(16).toString('hex')): { hash: string; salt: string } {
  return { hash: scryptSync(password, salt, 32).toString('hex'), salt };
}

export function verifyPassword(user: UserRow, password: string): boolean {
  if (!user.pass_hash) return false; // NPCs cannot log in
  const { hash } = hashPassword(password, user.salt);
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(user.pass_hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createSession(db: DB, userId: number, now: number, federated = false): string {
  const token = randomBytes(24).toString('base64url');
  db.prepare('INSERT INTO sessions (token, user_id, expires_at, federated) VALUES (?, ?, ?, ?)').run(
    token,
    userId,
    now + SESSION_DAYS * 86_400_000,
    Number(federated),
  );
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
  return token;
}

export function deleteSession(db: DB, token: string): void {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
}

export function tokenFrom(req: Request): string | undefined {
  const header = req.headers.authorization;
  return readCookie(req, SESSION_COOKIE) ?? (header?.startsWith('Bearer ') ? header.slice(7) : undefined);
}

export function readCookie(req: Request, name: string): string | undefined {
  const prefix = name + '=';
  return req.headers.cookie?.split(';').map((value) => value.trim())
    .find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

export function setSessionCookie(res: Response, token: string, secure: boolean): void {
  res.cookie(SESSION_COOKIE, token, { httpOnly: true, secure, sameSite: 'lax', path: '/', maxAge: SESSION_DAYS * 86_400_000 });
}

export function upgradeSessionCookie(req: Request, res: Response, secure: boolean): void {
  const token = tokenFrom(req);
  if (token && !readCookie(req, SESSION_COOKIE)) setSessionCookie(res, token, secure);
}

export function clearSessionCookie(res: Response, secure: boolean): void {
  res.clearCookie(SESSION_COOKIE, { httpOnly: true, secure, sameSite: 'lax', path: '/' });
}

export function sessionUser(db: DB, req: Request, now = Date.now(), federatedOnly = false): UserRow | undefined {
  const token = tokenFrom(req);
  if (!token) return;
  const row = db.prepare('SELECT user_id, federated FROM sessions WHERE token = ? AND expires_at > ?')
    .get(token, now) as { user_id: number; federated: number } | undefined;
  if (!row || (federatedOnly && !row.federated)) return;
  return userById(db, row.user_id);
}

declare module 'express-serve-static-core' {
  interface Request {
    user?: UserRow;
  }
}

/** Express middleware that requires a valid session and attaches `req.user`. */
export function requireAuth(db: DB, clock = Date.now, federatedOnly = false) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const now = clock();
    const user = sessionUser(db, req, now, federatedOnly);
    if (!user) return next(new HttpError(401, 'Please log in'));
    if (now - user.last_seen > 60_000) db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(now, user.id);
    req.user = user;
    next();
  };
}

/** A tiny fixed-window rate limiter keyed by IP, for login/register. */
export function rateLimit(limit: number, windowMs: number) {
  const hits = new Map<string, { count: number; reset: number }>();
  return (req: Request, _res: Response, next: NextFunction) => {
    const key = req.ip ?? 'unknown';
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || entry.reset < now) {
      hits.set(key, { count: 1, reset: now + windowMs });
      if (hits.size > 10_000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
      return next();
    }
    if (++entry.count > limit) return next(new HttpError(429, 'Too many attempts, try again in a minute'));
    next();
  };
}
