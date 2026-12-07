import type { RequestHandler } from 'express';
import type { Pool } from 'pg';
import type { Logger } from 'pino';
import type { EngineDeps, Id, UserNotification } from '../shared/types.ts';
import { loginRateLimits } from './auth/limits.ts';
import { createSignupLimiter, DEFAULT_SIGNUP_LIMITS, type SignupLimiter } from './auth/signup-limits.ts';
import { createUserLimiter, DISPLAY_NAME_LIMITS, JOIN_REQUEST_LIMITS, type UserLimiter } from './auth/user-limits.ts';
import type { Config } from './config.ts';

export interface AppContext extends EngineDeps {
  config: Config;
  logger: Logger;
  /** The real-time layer subscribes here to broadcast after each commit. */
  subscribe: (listener: (auctionId: Id) => void) => void;
  /** Pushes committed notifications to their recipients (ARCH 16.7). Never throws. */
  notify: (rows: UserNotification[]) => void;
  /** After a committed mark-read, so the user's other tabs stay in step. Never throws. */
  notifyRead: (userId: Id, notificationId: Id) => void;
  /** Called after logout destroyed a session, so its sockets are disconnected at once (SEC-103). */
  sessionEnded: (sessionId: string) => void;
  /** The real-time layer subscribes here for notification pushes and ended sessions. */
  subscribeUserEvents: (listener: UserEventListener) => void;
  /**
   * One instance per app (SEC-087): `login` is the single failed-login limiter shared by /login and
   * /invites/:token/accept; `signup` is the sign-up limiter (SEC-082).
   */
  limits: {
    login: RequestHandler[];
    signup: SignupLimiter;
    /** Rev 9 (SEC-104): join requests per seller; business-name changes per buyer. */
    joinRequests: UserLimiter;
    displayName: UserLimiter;
  };
}

export type UserEvent =
  | { kind: 'notification'; rows: UserNotification[] }
  | { kind: 'read'; userId: Id; notificationId: Id }
  | { kind: 'session_ended'; sessionId: string };
export type UserEventListener = (event: UserEvent) => void;

export function createContext(config: Config, pool: Pool, logger: Logger): AppContext {
  const listeners: ((auctionId: Id) => void)[] = [];
  const userListeners: UserEventListener[] = [];
  const emitUserEvent = (event: UserEvent) => {
    for (const listener of userListeners) {
      try {
        listener(event);
      } catch (err) {
        logger.error({ errName: (err as Error).name, kind: event.kind }, 'user event listener failed');
      }
    }
  };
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
      joinRequests: createUserLimiter(JOIN_REQUEST_LIMITS),
      displayName: createUserLimiter(DISPLAY_NAME_LIMITS),
    },
    subscribe: (listener) => void listeners.push(listener),
    subscribeUserEvents: (listener) => void userListeners.push(listener),
    notify: (rows) => {
      if (rows.length > 0) emitUserEvent({ kind: 'notification', rows });
    },
    notifyRead: (userId, notificationId) => emitUserEvent({ kind: 'read', userId, notificationId }),
    sessionEnded: (sessionId) => emitUserEvent({ kind: 'session_ended', sessionId }),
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
