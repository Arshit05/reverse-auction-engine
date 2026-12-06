// Rate limits (SEC-004, SEC-046). In-memory store: single instance by design (ARCH section 1).
import type { Request, RequestHandler } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import type { ApiError } from '../../shared/types.ts';
import { currentUser } from './session.ts';

const FIFTEEN_MIN = 15 * 60 * 1000;
const rejected: RequestHandler = (_req, res) => {
  res.status(429).json({ error: 'rate_limited' } satisfies ApiError);
};
const common = { standardHeaders: 'draft-8', legacyHeaders: false, handler: rejected } as const;

const ipKey = (req: Request) => `ip:${ipKeyGenerator(req.ip ?? '')}`;

/** API: 120 req/min per signed-in user, 60 req/min per IP otherwise. */
export function apiRateLimit(): RequestHandler {
  return rateLimit({
    ...common,
    windowMs: 60_000,
    limit: (req) => (currentUser(req) ? 120 : 60),
    keyGenerator: (req) => {
      const user = currentUser(req);
      return user ? `user:${user.id}` : ipKey(req);
    },
  });
}

/** Normalised login email from the raw body, or null when absent or invalid. */
export function loginEmailKey(body: unknown): string | null {
  const email = (body as { email?: unknown } | null)?.email;
  if (typeof email !== 'string') return null;
  const key = email.trim().toLowerCase();
  return key.length > 0 && key.length <= 254 ? key : null;
}

/** Login: failed attempts only, 20 per IP and 5 per email per 15 min; the next one gets 429. */
export function loginRateLimits(): RequestHandler[] {
  const failuresOnly = { ...common, windowMs: FIFTEEN_MIN, skipSuccessfulRequests: true };
  return [
    rateLimit({ ...failuresOnly, limit: 20, keyGenerator: ipKey }),
    rateLimit({
      ...failuresOnly,
      limit: 5,
      // Bodies without a usable email are still limited per IP above.
      skip: (req) => loginEmailKey(req.body) === null,
      keyGenerator: (req) => `email:${loginEmailKey(req.body) ?? ''}`,
    }),
  ];
}
