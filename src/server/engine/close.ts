// T07: start and close due auctions, resolve the end state and make the automatic award
// (PRD 2.1 and 3.4, FR-15, FR-16 auto award, ARCH section 7).
// Lock order (ARCH section 5): the auction row is locked first, as in bid (T06) and cancel, and
// every rule is re-checked under the lock with the DB clock (SEC-041, SEC-022). end_at is never
// written here, so a restart cannot move the end time (NFR-03).
import type pg from 'pg';
import { rules } from '../../shared/rules.ts';
import { idSchema } from '../../shared/schemas.ts';
import type {
  AuctionState, CloseIfDue, Id, StartIfDue, StartOutcome, UserNotification, Visibility,
} from '../../shared/types.ts';
import { countEligible } from '../api/setup-db.ts';
import { writeAudit } from '../audit.ts';
import { withTransaction } from '../db.ts';
import { addNotifications, dedupeKeys } from '../notifications.ts';

export const OVERRIDE_WINDOW = '24 hours'; // PRD 3.4 rule 1, from the actual close time
/** FR-78: a Listed auction goes Live only with at least this many approved participants. */
export const MIN_LISTED_PARTICIPANTS = 2;

interface LockedAuction {
  buyer_id: Id;
  product: string;
  state: AuctionState;
  visibility: Visibility;
  reserve_paise: string | null;
  tc_version: string;
}
interface ClockRow { now: string; start_at: Date; started: boolean; ended: boolean }
interface BestRow { seller_id: Id; best_bid_id: Id; best_paise: string; bid_count: string; participant_count: string }

/** Locks the auction row, then reads the DB clock. Null if the auction does not exist. */
async function lockWithClock(
  client: pg.PoolClient,
  auctionId: Id,
): Promise<(LockedAuction & ClockRow) | null> {
  const locked = await client.query<LockedAuction>(
    'SELECT buyer_id, product, state, visibility, reserve_paise, tc_version FROM auctions WHERE id = $1 FOR UPDATE',
    [auctionId],
  );
  const auction = locked.rows[0];
  if (!auction) return null;
  // Read after the lock so a bid or cancel that committed first is seen (AR-10).
  // `now` stays text so it round-trips to timestamptz without losing microseconds.
  const clock = await client.query<ClockRow>(
    `SELECT c.now::text AS now, a.start_at, a.start_at <= c.now AS started,
            a.end_at <= c.now AS ended
       FROM auctions a, (SELECT clock_timestamp() AS now) c WHERE a.id = $1`,
    [auctionId],
  );
  return { ...auction, ...clock.rows[0]! };
}

/** FR-78: the state a due Scheduled auction moves to. Private always goes Live. */
export function startState(visibility: Visibility, approvedCount: number): 'live' | 'waiting' {
  return visibility === 'private' || approvedCount >= MIN_LISTED_PARTICIPANTS ? 'live' : 'waiting';
}

interface ListedStart { approvedCount: number; state: 'live' | 'waiting'; pushes: UserNotification[] }

/**
 * Listed start (ARCH 16.5): Live with >= 2 approved (open requests lapse), else Waiting. Under the row lock.
 * Notifications are written in this transaction and returned for the push after commit (ARCH 16.7).
 */
async function startListed(
  client: pg.PoolClient, auctionId: Id, auction: LockedAuction & ClockRow,
): Promise<ListedStart> {
  const approvedCount = await countEligible(client, auctionId);
  const next = startState(auction.visibility, approvedCount);
  await client.query('UPDATE auctions SET state = $2, seq = seq + 1 WHERE id = $1', [auctionId, next]);
  if (next === 'waiting') {
    await writeAudit(client, {
      type: 'auction_start_deferred', auctionId, actorUserId: null,
      data: { approvedCount, startAt: auction.start_at.toISOString() },
    });
    const pushes = await addNotifications(client, [{
      userId: auction.buyer_id, type: 'auction_waiting', auctionId, params: { product: auction.product },
      dedupeKey: dedupeKeys.waiting(auctionId, auction.start_at),
    }]);
    return { approvedCount, state: next, pushes };
  }
  // Decisions close at the start: open requests lapse (system decision, decided_by NULL).
  const lapsed = await client.query<{ id: Id; seller_id: Id }>(
    `UPDATE join_requests SET status = 'lapsed', decided_at = $2::timestamptz
      WHERE auction_id = $1 AND status = 'requested' RETURNING id, seller_id`,
    [auctionId, auction.now],
  );
  await writeAudit(client, { type: 'auction_started', auctionId, actorUserId: null, data: { approvedCount } });
  if (lapsed.rows.length > 0) {
    await writeAudit(client, {
      type: 'join_requests_lapsed', auctionId, actorUserId: null,
      data: { requestIds: lapsed.rows.map((r) => r.id) },
    });
  }
  const pushes = await addNotifications(client, lapsed.rows.map((r) => ({
    userId: r.seller_id, type: 'join_request_lapsed' as const, auctionId, params: { product: auction.product },
    dedupeKey: dedupeKeys.requestOut(r.id),
  })));
  return { approvedCount, state: next, pushes };
}

/**
 * Scheduled -> Live once the DB clock reaches start_at; for a Listed auction Live or Waiting by the
 * approved count (FR-78). The only place a Listed auction leaves Scheduled (SEC-100).
 */
export const startIfDue: StartIfDue = async (deps, auctionId) => {
  if (!idSchema.safeParse(auctionId).success) return null;
  const started = await withTransaction(deps.pool, async (client): Promise<ListedStart | 'private' | null> => {
    const auction = await lockWithClock(client, auctionId);
    if (!auction || auction.state !== 'scheduled' || !auction.started) return null;
    if (auction.visibility === 'listed') return startListed(client, auctionId, auction);
    await client.query(`UPDATE auctions SET state = 'live', seq = seq + 1 WHERE id = $1`, [auctionId]);
    return 'private';
  });
  if (!started) return null;
  deps.onCommit(auctionId);
  if (started === 'private') return { state: 'live', approvedCount: null } satisfies StartOutcome;
  deps.notify?.(started.pushes);
  return { state: started.state, approvedCount: started.approvedCount };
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
