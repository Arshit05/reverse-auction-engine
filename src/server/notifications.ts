// Rev 9 notifications (FR-79, ARCH 16.7). Rows are written in the same transaction as the event that
// causes them and pushed only after commit (SEC-103). Items carry only the SEC-102 allow-list.
import type pg from 'pg';
import type {
  Id, NotificationItem, NotificationParams, NotificationType, UserNotification,
} from '../shared/types.ts';

export interface NewNotification {
  userId: Id;
  type: NotificationType;
  auctionId: Id;
  /** Only product and startAt are kept (SEC-102); anything else is dropped before the INSERT. */
  params: NotificationParams;
  dedupeKey: string;
}

export interface NotificationRow {
  id: Id;
  user_id: Id;
  type: NotificationType;
  auction_id: Id;
  params: unknown;
  created_at: Date;
  read_at: Date | null;
}

/** Explicit column list for every read (never `*`). */
export const NOTIFICATION_COLUMNS = 'id, user_id, type, auction_id, params, created_at, read_at';

/** Dedupe keys from ARCH 16.7: one item per recipient per event, even on retry. */
export const dedupeKeys = {
  requestIn: (requestId: Id) => `jr:${requestId}:in`,
  requestOut: (requestId: Id) => `jr:${requestId}:out`,
  waiting: (auctionId: Id, startAt: Date) => `wait:${auctionId}:${epochSeconds(startAt)}`,
  rescheduled: (auctionId: Id, startAt: Date) => `resched:${auctionId}:${epochSeconds(startAt)}`,
  cancelled: (auctionId: Id) => `cancel:${auctionId}`,
};

function epochSeconds(value: Date): number {
  return Math.floor(value.getTime() / 1000);
}

/** SEC-102: keeps product and startAt only, and only when they are strings. */
export function safeParams(raw: unknown): NotificationParams {
  const params: NotificationParams = {};
  if (raw === null || typeof raw !== 'object') return params;
  const { product, startAt } = raw as Record<string, unknown>;
  if (typeof product === 'string') params.product = product;
  if (typeof startAt === 'string') params.startAt = startAt;
  return params;
}

/** The only shape that leaves the server (REST and socket). */
export function toItem(row: NotificationRow): NotificationItem {
  return {
    id: row.id,
    type: row.type,
    auctionId: row.auction_id,
    params: safeParams(row.params),
    createdAt: row.created_at.toISOString(),
    read: row.read_at !== null,
  };
}

export function toUserNotification(row: NotificationRow): UserNotification {
  return { userId: row.user_id, item: toItem(row) };
}

/**
 * Sellers told about a Listed auction's reschedule or cancel (ARCH 16.7): every seller with an accepted
 * invitation plus every seller with an open join request. Call under the auction row lock.
 */
export async function listedAudience(client: Pick<pg.ClientBase, 'query'>, auctionId: Id): Promise<Id[]> {
  const r = await client.query<{ seller_id: Id }>(
    `SELECT seller_id FROM invitations WHERE auction_id = $1 AND used_at IS NOT NULL AND seller_id IS NOT NULL
     UNION
     SELECT seller_id FROM join_requests WHERE auction_id = $1 AND status = 'requested'`,
    [auctionId],
  );
  return r.rows.map((row) => row.seller_id);
}

/**
 * Inserts inside the caller's transaction; duplicates (same user and dedupe key) are skipped.
 * Returns only the rows inserted now, for the caller to pass to ctx.notify after COMMIT.
 */
export async function addNotifications(
  client: Pick<pg.ClientBase, 'query'>,
  rows: readonly NewNotification[],
): Promise<UserNotification[]> {
  if (rows.length === 0) return [];
  const inserted = await client.query<NotificationRow>(
    `INSERT INTO notifications (user_id, type, auction_id, params, dedupe_key)
     SELECT * FROM unnest($1::uuid[], $2::text[], $3::uuid[], $4::jsonb[], $5::text[])
     ON CONFLICT (user_id, dedupe_key) DO NOTHING
     RETURNING ${NOTIFICATION_COLUMNS}`,
    [
      rows.map((r) => r.userId),
      rows.map((r) => r.type),
      rows.map((r) => r.auctionId),
      rows.map((r) => JSON.stringify(safeParams(r.params))),
      rows.map((r) => r.dedupeKey),
    ],
  );
  return inserted.rows.map(toUserNotification);
}
