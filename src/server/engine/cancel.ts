// T07: buyer cancels an auction with a reason (PRD 3.3, FR-17, ARCH section 7).
// Lock order (ARCH section 5): the auction row is locked first, before any other read or write,
// the same as bid (T06), close and override, so exactly one of them wins a race (SEC-041).
import { idSchema } from '../../shared/schemas.ts';
import type { AuctionState, CancelAuction, ErrorCode, Id } from '../../shared/types.ts';
import { writeAudit } from '../audit.ts';
import { withTransaction } from '../db.ts';

export const REASON_MIN = 10; // SEC-047, matches the DB CHECK on auctions.cancel_reason
export const REASON_MAX = 500;

const CANCELLABLE: readonly AuctionState[] = ['draft', 'scheduled', 'live'];

/**
 * Length in characters (code points), as Postgres `length()` counts them. The zod schema counts
 * UTF-16 units, so this is re-checked here to avoid a CHECK violation (500) on non-BMP text.
 */
export function isValidReason(reason: string): boolean {
  const length = [...reason].length;
  return length >= REASON_MIN && length <= REASON_MAX;
}

/**
 * Pure state rule. Draft, Scheduled and Live may be cancelled; Scheduled and Live only strictly
 * before the (extended) end time by the DB clock. Draft has no running clock.
 */
export function cancelDenial(state: AuctionState, endedByDbClock: boolean): 'conflict' | null {
  if (!CANCELLABLE.includes(state)) return 'conflict';
  if (state !== 'draft' && endedByDbClock) return 'conflict';
  return null;
}

interface LockedAuction { buyer_id: Id; state: AuctionState }
interface ClockRow { ended: boolean; bid_count: string }

export const cancelAuction: CancelAuction = async (deps, actor, auctionId, rawReason) => {
  const reason = rawReason.trim();
  if (!idSchema.safeParse(auctionId).success) return { ok: false, error: 'not_found' };
  if (!isValidReason(reason)) return { ok: false, error: 'invalid_input' };

  const result = await withTransaction(deps.pool, async (client): Promise<ErrorCode | null> => {
    const locked = await client.query<LockedAuction>(
      'SELECT buyer_id, state FROM auctions WHERE id = $1 FOR UPDATE',
      [auctionId],
    );
    const auction = locked.rows[0];
    if (!auction) return 'not_found';
    if (auction.buyer_id !== actor.userId) return 'forbidden'; // ownership re-checked under the lock

    // DB clock read after the lock (SEC-022, AR-10).
    const clock = await client.query<ClockRow>(
      `SELECT a.end_at <= clock_timestamp() AS ended,
              (SELECT count(*) FROM bids b WHERE b.auction_id = a.id) AS bid_count
         FROM auctions a WHERE a.id = $1`,
      [auctionId],
    );
    const { ended, bid_count: bidCount } = clock.rows[0]!;
    const denial = cancelDenial(auction.state, ended);
    if (denial) return denial;

    await client.query(
      `UPDATE auctions SET state = 'cancelled', cancel_reason = $2, seq = seq + 1 WHERE id = $1`,
      [auctionId, reason],
    );
    await writeAudit(client, {
      type: 'auction_cancelled',
      auctionId,
      actorUserId: actor.userId,
      ip: actor.ip || null,
      data: { previousState: auction.state, reason, bidCount: Number(bidCount) },
    });
    return null;
  });

  if (result) return { ok: false, error: result };
  deps.onCommit(auctionId);
  return { ok: true };
};
