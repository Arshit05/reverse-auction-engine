// T07: start and close due auctions, resolve the end state and make the automatic award
// (PRD 2.1 and 3.4, FR-15, FR-16 auto award, ARCH section 7).
// Lock order (ARCH section 5): the auction row is locked first, as in bid (T06) and cancel, and
// every rule is re-checked under the lock with the DB clock (SEC-041, SEC-022). end_at is never
// written here, so a restart cannot move the end time (NFR-03).
import type pg from 'pg';
import { rules } from '../../shared/rules.ts';
import { idSchema } from '../../shared/schemas.ts';
import type { AuctionState, CloseIfDue, Id, StartIfDue } from '../../shared/types.ts';
import { writeAudit } from '../audit.ts';
import { withTransaction } from '../db.ts';

export const OVERRIDE_WINDOW = '24 hours'; // PRD 3.4 rule 1, from the actual close time

interface LockedAuction {
  state: AuctionState;
  reserve_paise: string | null;
  tc_version: string;
}
interface ClockRow { now: string; started: boolean; ended: boolean }
interface BestRow { seller_id: Id; best_bid_id: Id; best_paise: string; bid_count: string; participant_count: string }

/** Locks the auction row, then reads the DB clock. Null if the auction does not exist. */
async function lockWithClock(
  client: pg.PoolClient,
  auctionId: Id,
): Promise<(LockedAuction & ClockRow) | null> {
  const locked = await client.query<LockedAuction>(
    'SELECT state, reserve_paise, tc_version FROM auctions WHERE id = $1 FOR UPDATE',
    [auctionId],
  );
  const auction = locked.rows[0];
  if (!auction) return null;
  // Read after the lock so a bid or cancel that committed first is seen (AR-10).
  // `now` stays text so it round-trips to timestamptz without losing microseconds.
  const clock = await client.query<ClockRow>(
    `SELECT c.now::text AS now, a.start_at <= c.now AS started, a.end_at <= c.now AS ended
       FROM auctions a, (SELECT clock_timestamp() AS now) c WHERE a.id = $1`,
    [auctionId],
  );
  return { ...auction, ...clock.rows[0]! };
}

/** Scheduled -> Live once the DB clock reaches start_at. */
export const startIfDue: StartIfDue = async (deps, auctionId) => {
  if (!idSchema.safeParse(auctionId).success) return;
  const started = await withTransaction(deps.pool, async (client) => {
    const auction = await lockWithClock(client, auctionId);
    if (!auction || auction.state !== 'scheduled' || !auction.started) return false;
    await client.query(`UPDATE auctions SET state = 'live', seq = seq + 1 WHERE id = $1`, [auctionId]);
    return true;
  });
  if (started) deps.onCommit(auctionId);
};

/**
 * Live -> No Bids | Reserve Price Not Met | Awarded once the DB clock reaches the (extended)
 * end_at. Closed is transient and never stored. Cancelled auctions are never touched.
 */
export const closeIfDue: CloseIfDue = async (deps, auctionId) => {
  if (!idSchema.safeParse(auctionId).success) return;
  const closed = await withTransaction(deps.pool, async (client) => {
    const auction = await lockWithClock(client, auctionId);
    if (!auction || auction.state !== 'live' || !auction.ended) return false;

    // L1 by AR-4: lowest amount, then earlier lock sequence.
    const best = await client.query<BestRow>(
      `SELECT p.seller_id, p.best_bid_id, p.best_paise,
              (SELECT count(*) FROM bids b WHERE b.auction_id = p.auction_id) AS bid_count,
              (SELECT count(*) FROM participants q WHERE q.auction_id = p.auction_id) AS participant_count
         FROM participants p WHERE p.auction_id = $1
        ORDER BY p.best_paise, p.best_seq LIMIT 1`,
      [auctionId],
    );
    const l1 = best.rows[0];
    const endState = rules.resolveEndState({
      bestPaise: l1 ? Number(l1.best_paise) : null,
      reservePaise: auction.reserve_paise === null ? null : Number(auction.reserve_paise),
    });

    let awardId: Id | null = null;
    if (endState === 'awarded' && l1) {
      const award = await client.query<{ id: Id }>(
        `INSERT INTO awards (auction_id, seller_id, amount_paise, kind, actor_user_id, tc_version, created_at)
         VALUES ($1, $2, $3, 'auto', NULL, $4, $5::timestamptz) RETURNING id`,
        [auctionId, l1.seller_id, l1.best_paise, auction.tc_version, auction.now],
      );
      awardId = award.rows[0]!.id;
    }

    await client.query(
      `UPDATE auctions
          SET state = $2, closed_at = $3::timestamptz, seq = seq + 1, current_award_id = $4,
              override_deadline = CASE WHEN $4::uuid IS NULL THEN NULL
                                       ELSE $3::timestamptz + $5::interval END
        WHERE id = $1`,
      [auctionId, endState, auction.now, awardId, OVERRIDE_WINDOW],
    );
    await writeAudit(client, {
      type: 'auction_closed',
      auctionId,
      actorUserId: null,
      data: {
        endState,
        closedAt: auction.now,
        bidCount: Number(l1?.bid_count ?? 0),
        bidderCount: Number(l1?.participant_count ?? 0),
      },
    });
    if (awardId && l1) {
      await writeAudit(client, {
        type: 'award_auto',
        auctionId,
        actorUserId: null, // system actor
        data: {
          awardId,
          sellerId: l1.seller_id,
          bidId: l1.best_bid_id,
          amountPaise: Number(l1.best_paise),
          tcVersion: auction.tc_version,
        },
      });
    }
    return true;
  });
  if (closed) deps.onCommit(auctionId);
};
