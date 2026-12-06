// Server-side sessions in Postgres (SEC-005) with hardened cookies (SEC-006).
import connectPgSimple from 'connect-pg-simple';
import type { Request, RequestHandler } from 'express';
import session from 'express-session';
import type { Id, Role } from '../../shared/types.ts';
import type { AppContext } from '../context.ts';

declare module 'express-session' {
  interface SessionData {
    userId: Id;
    role: Role;
    /** Login time (ms since epoch), for the absolute timeout. */
    authAt: number;
  }
}

export const IDLE_TIMEOUT_MS = 2 * 60 * 60 * 1000;
export const ABSOLUTE_TIMEOUT_MS = 12 * 60 * 60 * 1000;

export interface SessionUser {
  id: Id;
  role: Role;
}

export function sessionCookieName(isProduction: boolean): string {
  return isProduction ? '__Host-sid' : 'sid';
}

export function sessionCookieOptions(isProduction: boolean) {
  // Secure only in production: local dev runs plain HTTP behind the Vite proxy.
  return { httpOnly: true, secure: isProduction, sameSite: 'lax' as const, path: '/' };
}

const PgStore = connectPgSimple(session);
const cache = new WeakMap<AppContext, RequestHandler>();

/**
 * One session middleware per app context, shared by HTTP and (T08) the Socket.IO handshake.
 * Idle timeout: rolling cookie and store expiry of 2 h. Absolute timeout: see enforceAbsoluteTimeout.
 */
export function sessionMiddleware(ctx: AppContext): RequestHandler {
  const existing = cache.get(ctx);
  if (existing) return existing;
  const { isProduction, sessionSecret } = ctx.config;
  const store = new PgStore({
    pool: ctx.pool,
    tableName: 'sessions',
    createTableIfMissing: false, // created by migrations
    errorLog: (...args: unknown[]) => {
      const err = args.find((a): a is Error => a instanceof Error);
      ctx.logger.error({ errName: err?.name, errCode: (err as { code?: string } | undefined)?.code }, 'session store error');
    },
  });
  const middleware = session({
    store,
    name: sessionCookieName(isProduction),
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false, // no session row or cookie until login
    rolling: true,
    unset: 'destroy',
    cookie: { ...sessionCookieOptions(isProduction), maxAge: IDLE_TIMEOUT_MS },
  });
  cache.set(ctx, middleware);
  return middleware;
}

/** Ends sessions older than 12 h since login, whatever their activity (SEC-005). */
export function enforceAbsoluteTimeout(now: () => number = Date.now): RequestHandler {
  return (req, _res, next) => {
    const s = req.session as Request['session'] | undefined;
    if (!s?.userId) return next();
    if (typeof s.authAt === 'number' && now() - s.authAt <= ABSOLUTE_TIMEOUT_MS) return next();
    s.destroy((err: unknown) => next(err));
  };
}

/** The signed-in user, or null. Safe after destroy (req.session is then undefined). */
export function currentUser(req: Request): SessionUser | null {
  const s = req.session as Request['session'] | undefined;
  return s?.userId && s.role ? { id: s.userId, role: s.role } : null;
}

export function regenerateSession(req: Request): Promise<void> {
  return new Promise((resolve, reject) => req.session.regenerate((err: unknown) => (err ? reject(err) : resolve())));
}

export function saveSession(req: Request): Promise<void> {
  return new Promise((resolve, reject) => req.session.save((err: unknown) => (err ? reject(err) : resolve())));
}

export function destroySession(req: Request): Promise<void> {
  const s = req.session as Request['session'] | undefined;
  if (!s) return Promise.resolve();
  return new Promise((resolve, reject) => s.destroy((err: unknown) => (err ? reject(err) : resolve())));
}
