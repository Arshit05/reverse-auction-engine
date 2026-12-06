import type { RequestHandler } from 'express';
import type { Pool } from 'pg';
import type { Logger } from 'pino';
import type { EngineDeps, Id } from '../shared/types.ts';
import { loginRateLimits } from './auth/limits.ts';
import { createSignupLimiter, DEFAULT_SIGNUP_LIMITS, type SignupLimiter } from './auth/signup-limits.ts';
import type { Config } from './config.ts';

export interface AppContext extends EngineDeps {
  config: Config;
  logger: Logger;
  /** The real-time layer subscribes here to broadcast after each commit. */
  subscribe: (listener: (auctionId: Id) => void) => void;
  /**
   * One instance per app (SEC-087): `login` is the single failed-login limiter shared by /login and
   * /invites/:token/accept; `signup` is the sign-up limiter (SEC-082).
   */
  limits: { login: RequestHandler[]; signup: SignupLimiter };
}

export function createContext(config: Config, pool: Pool, logger: Logger): AppContext {
  const listeners: ((auctionId: Id) => void)[] = [];
  return {
    config,
    pool,
    logger,
    limits: {
      login: loginRateLimits(),
      signup: createSignupLimiter(() => logger.warn('global sign-up limit reached; sign-ups paused for this window'), Date.now, {
        ...DEFAULT_SIGNUP_LIMITS,
        perHour: DEFAULT_SIGNUP_LIMITS.perHour * (config.signupLimitMultiplier ?? 1),
        perDay: DEFAULT_SIGNUP_LIMITS.perDay * (config.signupLimitMultiplier ?? 1),
      }),
    },
    subscribe: (listener) => void listeners.push(listener),
    onCommit: (auctionId) => {
      for (const listener of listeners) {
        try {
          listener(auctionId);
        } catch (err) {
          logger.error({ err, auctionId }, 'commit listener failed');
        }
      }
    },
  };
}
