// After every commit (ctx.onCommit) push a filtered snapshot to each recipient room (ARCH section 6).
// Rooms: a:{id}:buyer (owner only) and a:{id}:s:{sellerId} (one seller only), so each payload is
// built for exactly one user. Broadcasts per auction run one at a time; commits that arrive while
// one runs are coalesced into a single follow-up read, so emitted seq never goes backwards.
import type { Logger } from 'pino';
import type pg from 'pg';
import type { AuctionUpdate, Id, Snapshot } from '../../shared/types.ts';
import { buyerSnapshot, loadAuctionData, sellerSnapshot, type AuctionData } from '../engine/snapshot.ts';

export const buyerRoom = (auctionId: Id) => `a:${auctionId}:buyer`;
export const sellerRoom = (auctionId: Id, sellerId: Id) => `a:${auctionId}:s:${sellerId}`;
export const userRoom = (userId: Id) => `u:${userId}`;

export interface RoomEmitter {
  /** Sockets currently in the room (0 when it does not exist). */
  size(room: string): number;
  emit(room: string, update: AuctionUpdate): void;
}

export function toUpdate(snapshot: Snapshot): AuctionUpdate {
  return { seq: snapshot.seq, serverTime: snapshot.serverTime, snapshot };
}

/** Emits one data read to every occupied room of the auction. Pure apart from the emitter. */
export function publish(data: AuctionData, rooms: RoomEmitter): void {
  const id = data.auction.id;
  if (rooms.size(buyerRoom(id)) > 0) rooms.emit(buyerRoom(id), toUpdate(buyerSnapshot(data)));
  for (const invitation of data.invitations) {
    if (!invitation.seller_id) continue;
    const room = sellerRoom(id, invitation.seller_id);
    if (rooms.size(room) === 0) continue;
    const snapshot = sellerSnapshot(data, invitation.seller_id);
    if (snapshot) rooms.emit(room, toUpdate(snapshot));
  }
}

export function createBroadcaster(pool: pg.Pool, rooms: RoomEmitter, logger: Logger) {
  const running = new Map<Id, { again: boolean }>();
  let stopped = false;

  async function run(auctionId: Id): Promise<void> {
    const entry = { again: true };
    running.set(auctionId, entry);
    try {
      while (entry.again && !stopped) {
        entry.again = false;
        try {
          const data = await loadAuctionData(pool, auctionId);
          if (data) publish(data, rooms);
        } catch (err) {
          // Clients recover through the seq gap or reconnect snapshot (FR-13, FR-14).
          logger.error({ errName: (err as Error).name, errCode: (err as { code?: string }).code, auctionId }, 'broadcast failed');
        }
      }
    } finally {
      running.delete(auctionId);
    }
  }

  return {
    /** Schedules a broadcast; never throws. Resolves when this auction's queue is drained. */
    notify(auctionId: Id): Promise<void> {
      const current = running.get(auctionId);
      if (current) {
        current.again = true;
        return Promise.resolve();
      }
      return run(auctionId);
    },
    stop() {
      stopped = true;
    },
  };
}
