// API security middleware (T04): Origin/CSRF check, sessions, absolute timeout, API rate limit.
// Route-level guards live in guards.ts; api/index.ts uses apiMiddleware().
import type { RequestHandler } from 'express';
import type { ApiError } from '../../shared/types.ts';
import type { AppContext } from '../context.ts';
import { apiRateLimit } from './limits.ts';
import { enforceAbsoluteTimeout, sessionMiddleware } from './session.ts';

export { checkAuctionAccess, requireAuctionAccess, requireAuth, requireRole } from './guards.ts';
export { currentUser, sessionMiddleware } from './session.ts';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * SEC-015: state-changing requests need `Origin` equal to APP_ORIGIN and a JSON body.
 * Together with SameSite=Lax this blocks CSRF; no CORS headers are ever sent.
 */
export function originCheck(appOrigin: string): RequestHandler {
  return (req, res, next) => {
    if (SAFE_METHODS.has(req.method)) return next();
    if (req.get('origin') === appOrigin && req.is('application/json')) return next();
    res.status(403).json({ error: 'forbidden' } satisfies ApiError);
  };
}

/** Runs before every /api router, in order. */
export function apiMiddleware(ctx: AppContext): RequestHandler[] {
  return [
    originCheck(ctx.config.appOrigin),
    sessionMiddleware(ctx),
    enforceAbsoluteTimeout(),
    apiRateLimit(),
  ];
}
