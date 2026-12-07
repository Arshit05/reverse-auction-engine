// T11: buyer override of the automatic award (PRD 3.4 rules 1-7, FR-16, ARCH section 7).
// Lock order (ARCH section 5): the auction row is locked first, as in bid, close and cancel, and
// every rule is re-checked under the lock with the DB clock (SEC-041, SEC-022). The original award
// row is never touched: a new `override` row is inserted and the auction points at it (SEC-020).
import { checkOverride } from '../../shared/rules.ts';
import { idSchema } from '../../shared/schemas.ts';
import type { AuctionState, ErrorCode, Id, OverrideAward, OverrideDenial } from '../../shared/types.ts';
import { ELIGIBLE_SQL } from '../api/setup-db.ts';
import { writeAudit } from '../audit.ts';
import { withTransaction } from '../db.ts';
import { isValidReason } from './cancel.ts';

interface LockedAuction {
  buyer_id: Id;
  state: AuctionState;
  overridden: boolean;
  override_deadline: Date | null;
  current_award_id: Id | null;
  reserve_paise: string | null;
  tc_version: string;
}
interface AwardRow { id: Id; seller_id: Id; amount_paise: string }
interface TargetRow { approved: boolean; best_bid_id: Id | null; best_paise: string | null }

export const overrideAward: OverrideAward = async (deps, actor, auctionId, input) => {
  const reason = input.reason.trim();
  if (!idSchema.safeParse(auctionId).success) return { ok: false, error: 'not_found' };
  if (!idSchema.safeParse(input.sellerId).success) return { ok: false, error: 'invalid_input' };
  if (!isValidReason(reason)) return { ok: false, error: 'reason_too_short' };

  const result = await withTransaction(deps.pool, async (client): Promise<ErrorCode | OverrideDenial | null> => {
    const locked = await client.query<LockedAuction>(
      `SELECT buyer_id, state, overridden, override_deadline, current_award_id, reserve_paise, tc_version
         FROM auctions WHERE id = $1 FOR UPDATE`,
      [auctionId],
    );
    const auction = locked.rows[0];
    if (!auction) return 'not_found';
    if (auction.buyer_id !== actor.userId) return 'forbidden'; // ownership re-checked under the lock

    // DB clock after the lock (SEC-022). `now` stays text to keep microseconds for created_at.
    const clock = await client.query<{ now: string; now_date: Date }>(
      'SELECT c.now::text AS now, c.now AS now_date FROM (SELECT clock_timestamp() AS now) c',
    );
    const { now, now_date: nowDate } = clock.rows[0]!;

    const current = auction.current_award_id === null ? undefined : (await client.query<AwardRow>(
      'SELECT id, seller_id, amount_paise FROM awards WHERE id = $1',
      [auction.current_award_id],
    )).rows[0];

    // Target: an approved participant of this auction (ELIGIBLE_SQL, ARCH 16.4a), with its lowest bid.
    const target = (await client.query<TargetRow>(
      `SELECT COALESCE(${ELIGIBLE_SQL}, false) AS approved, pt.best_bid_id, pt.best_paise
         FROM (SELECT 1) one
         LEFT JOIN invitations i ON i.auction_id = $1 AND i.seller_id = $2 AND i.used_at IS NOT NULL
         LEFT JOIN seller_profiles p ON p.seller_id = i.seller_id AND p.buyer_id = $3
         LEFT JOIN participants pt ON pt.auction_id = $1 AND pt.seller_id = i.seller_id`,
      [auctionId, input.sellerId, auction.buyer_id],
    )).rows[0]!;

    const denial = checkOverride({
      state: auction.state,
      overridden: auction.overridden,
      now: nowDate,
      deadline: auction.override_deadline ?? nowDate, // no deadline means no window
      reason,
      currentWinnerId: current?.seller_id ?? '',
      targetId: input.sellerId,
      targetApproved: target.approved,
      targetBestPaise: target.best_paise === null ? null : Number(target.best_paise),
      reservePaise: auction.reserve_paise === null ? null : Number(auction.reserve_paise),
    });
    if (denial) return denial;
    if (!current || target.best_paise === null) return 'conflict'; // unreachable after checkOverride

    const inserted = await client.query<{ id: Id }>(
      `INSERT INTO awards (auction_id, seller_id, amount_paise, kind, reason, actor_user_id, tc_version,
                           created_at, prev_award_id)
       VALUES ($1, $2, $3, 'override', $4, $5, $6, $7::timestamptz, $8) RETURNING id`,
      [auctionId, input.sellerId, target.best_paise, reason, actor.userId, auction.tc_version, now, current.id],
    );
    const awardId = inserted.rows[0]!.id;
    await client.query(
      'UPDATE auctions SET overridden = true, current_award_id = $2, seq = seq + 1 WHERE id = $1',
      [auctionId, awardId],
    );
    await writeAudit(client, {
      type: 'award_override',
      auctionId,
      actorUserId: actor.userId,
      ip: actor.ip || null,
      data: {
        awardId,
        prevAwardId: current.id,
        originalSellerId: current.seller_id,
        originalAmountPaise: Number(current.amount_paise),
        sellerId: input.sellerId,
        bidId: target.best_bid_id,
        amountPaise: Number(target.best_paise),
        reason,
        tcVersion: auction.tc_version,
        at: now,
      },
    });
    return null;
  });

  if (result) return { ok: false, error: result };
  deps.onCommit(auctionId);
  return { ok: true };
};
