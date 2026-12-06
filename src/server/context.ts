import type { Pool } from 'pg';
import type { Logger } from 'pino';
import type { EngineDeps, Id } from '../shared/types.ts';
import type { Config } from './config.ts';

export interface AppContext extends EngineDeps {
  config: Config;
  logger: Logger;
  /** The real-time layer subscribes here to broadcast after each commit. */
  subscribe: (listener: (auctionId: Id) => void) => void;
}

export function createContext(config: Config, pool: Pool, logger: Logger): AppContext {
  const listeners: ((auctionId: Id) => void)[] = [];
  return {
    config,
    pool,
    logger,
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
