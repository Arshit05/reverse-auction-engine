// L02: notification helpers (SEC-102 allow-list, ARCH 16.7 dedupe keys) and the context event bus.
import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { notificationsQuerySchema } from '../../src/server/api/routes/notifications.ts';
import { createContext, type UserEvent } from '../../src/server/context.ts';
import { createLogger } from '../../src/server/logger.ts';
import {
  addNotifications, dedupeKeys, safeParams, toItem, type NotificationRow,
} from '../../src/server/notifications.ts';

const ID = '11111111-1111-4111-8111-111111111111';
const AUCTION = '22222222-2222-4222-8222-222222222222';

describe('notification helpers (SEC-102)', () => {
  it('keeps only product and startAt strings in params', () => {
    expect(safeParams({ product: 'Steel', startAt: '2026-12-07T10:00:00.000Z', price: 1000, email: 'a@b.c' }))
      .toEqual({ product: 'Steel', startAt: '2026-12-07T10:00:00.000Z' });
    expect(safeParams({ product: 5, startAt: null })).toEqual({});
    expect(safeParams(null)).toEqual({});
    expect(safeParams('text')).toEqual({});
  });

  it('maps a row to exactly the allow-listed item keys', () => {
    const row: NotificationRow = {
      id: ID, user_id: 'u', type: 'auction_waiting', auction_id: AUCTION,
      params: { product: 'Steel', reason: 'secret reason', ceiling: 9 },
      created_at: new Date('2026-12-07T10:00:00Z'), read_at: null,
    };
    const item = toItem(row);
    expect(Object.keys(item).sort()).toEqual(['auctionId', 'createdAt', 'id', 'params', 'read', 'type']);
    expect(item).toEqual({
      id: ID, type: 'auction_waiting', auctionId: AUCTION, params: { product: 'Steel' },
      createdAt: '2026-12-07T10:00:00.000Z', read: false,
    });
    expect(toItem({ ...row, read_at: new Date() }).read).toBe(true);
  });

  it('builds the ARCH 16.7 dedupe keys', () => {
    const start = new Date('2026-12-07T10:00:00Z');
    expect(dedupeKeys.requestIn(ID)).toBe(`jr:${ID}:in`);
    expect(dedupeKeys.requestOut(ID)).toBe(`jr:${ID}:out`);
    expect(dedupeKeys.waiting(AUCTION, start)).toBe(`wait:${AUCTION}:${start.getTime() / 1000}`);
    expect(dedupeKeys.rescheduled(AUCTION, start)).toBe(`resched:${AUCTION}:${start.getTime() / 1000}`);
    expect(dedupeKeys.cancelled(AUCTION)).toBe(`cancel:${AUCTION}`);
    expect(dedupeKeys.waiting(AUCTION, start).length).toBeLessThanOrEqual(200);
  });

  it('runs no query for an empty batch and strips params before the INSERT', async () => {
    const query = vi.fn(async () => ({ rows: [] }));
    expect(await addNotifications({ query } as never, [])).toEqual([]);
    expect(query).not.toHaveBeenCalled();
    await addNotifications({ query } as never, [{
      userId: ID, type: 'auction_cancelled', auctionId: AUCTION, dedupeKey: 'k',
      params: { product: 'Steel', ...({ reason: 'do not store' } as object) },
    }]);
    const params = (query.mock.calls[0] as unknown as [string, unknown[][]])[1];
    expect(params[3]).toEqual([JSON.stringify({ product: 'Steel' })]);
  });

  it('validates the list query strictly', () => {
    expect(notificationsQuerySchema.parse({})).toEqual({ limit: 20 });
    expect(notificationsQuerySchema.parse({ limit: '50', before: ID })).toEqual({ limit: 50, before: ID });
    for (const bad of [{ limit: '0' }, { limit: '51' }, { limit: '1.5' }, { before: 'x' }, { other: '1' }]) {
      expect(notificationsQuerySchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe('context user events', () => {
  const setup = () => {
    const config = {
      databaseUrl: 'postgres://unused', sessionSecret: 'x'.repeat(32),
      appOrigin: 'http://localhost:5173', port: 0, isProduction: false,
    };
    return createContext(config, {} as Pool, createLogger({ write: () => undefined }));
  };

  it('delivers notify, read and session-end events and isolates failing listeners', () => {
    const ctx = setup();
    const seen: UserEvent[] = [];
    ctx.subscribeUserEvents(() => {
      throw new Error('boom');
    });
    ctx.subscribeUserEvents((e) => void seen.push(e));
    ctx.notify([]); // nothing to push: no event
    const item = {
      id: ID, type: 'auction_waiting' as const, auctionId: AUCTION, params: {}, createdAt: 'x', read: false,
    };
    ctx.notify([{ userId: 'u1', item }]);
    ctx.notifyRead('u1', ID);
    ctx.sessionEnded('sid-1');
    expect(seen).toEqual([
      { kind: 'notification', rows: [{ userId: 'u1', item }] },
      { kind: 'read', userId: 'u1', notificationId: ID },
      { kind: 'session_ended', sessionId: 'sid-1' },
    ]);
  });
});
