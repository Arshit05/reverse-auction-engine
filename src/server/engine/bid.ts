// Bid transaction (FR-08..FR-12, ARCH section 5). Callable without HTTP.
// Lock order: the auction row (FOR UPDATE) is always taken first; every other read and write in
// the transaction happens after it, so bids, cancel and close on one auction are serialised (SEC-041).
// All rule checks (route guards included) are re-done here under the lock. Times come from the DB
// clock read after the lock (SEC-022, SEC-042). Rule logic lives in src/shared/rules.ts.
import { isIP } from 'node:net';
import type pg from 'pg';
import { MAX_PAISE, MIN_PAISE, type Paise } from '../../shared/money.ts';
import { applyExtension, nextValidBid, validateBid } from '../../shared/rules.ts';
import { idSchema } from '../../shared/schemas.ts';
import type { Actor, BidOutcome, BidRejectReason, Id, PlaceBid, Visibility } from '../../shared/types.ts';
import { ELIGIBLE_SQL } from '../api/setup-db.ts';
import { writeAudit } from '../audit.ts';
import { withTransaction } from '../db.ts';

const UNIQUE_VIOLATION = '23505';

interface LockedAuction {
  buyer_id: Id;
  state: string;
  visibility: Visibility;
  ceiling_paise: string; // pg returns bigint as string
  step_paise: string;
  seq: string;
  end_at: Date;
  ext_count: number;
  tc_version: string;
}

interface BidderView {
  now: Date;
  started: boolean;
  before_end: boolean;
  l1_paise: string | null;
  invited: boolean;
  eligible: boolean; // ELIGIBLE_SQL (ARCH 16.4a)
  rules_ok: boolean;
  own_best: string | null;
}

interface StoredRequest {
  auction_id: Id;
  seller_id: Id;
  outcome: BidOutcome;
}

type BidInput = Parameters<PlaceBid>[2];

const toPaise = (value: string | null): Paise | null => (value === null ? null : Number(value));

function reject(reason: BidRejectReason, now: Date, nextValidPaise: Paise | null = null): BidOutcome {
  return { accepted: false, reason, serverTime: now.toISOString(), nextValidPaise };
}

function isValidInput(actor: Actor, bid: BidInput): boolean {
  return (
    idSchema.safeParse(actor.userId).success &&
    idSchema.safeParse(bid.auctionId).success &&
    idSchema.safeParse(bid.requestId).success &&
    Number.isSafeInteger(bid.amountPaise) &&
    bid.amountPaise >= MIN_PAISE &&
    bid.amountPaise <= MAX_PAISE &&
    typeof bid.confirmedUnusual === 'boolean'
  );
}

/** AR-11 / SEC-043: the stored outcome only for the same seller on the same auction. */
function replay(stored: StoredRequest, actor: Actor, bid: BidInput, now: Date): BidOutcome {
  if (stored.seller_id === actor.userId && stored.auction_id === bid.auctionId) return stored.outcome;
  return reject('request_id_reused', now);
}

async function findRequest(db: Pick<pg.ClientBase, 'query'>, requestId: Id): Promise<StoredRequest | null> {
  const r = await db.query<StoredRequest>(
    'SELECT auction_id, seller_id, outcome FROM bid_requests WHERE request_id = $1',
    [requestId],
  );
  return r.rows[0] ?? null;
}

async function dbNow(db: Pick<pg.ClientBase, 'query'>): Promise<Date> {
  const r = await db.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  return r.rows[0]?.now ?? new Date(); // the row always exists
}

/** Reads the bidder's standing and the DB clock. Runs after the lock, so it sees the latest commits. */
async function readBidderView(client: pg.PoolClient, auctionId: Id, sellerId: Id): Promise<BidderView> {
  const r = await client.query<BidderView>(
    `WITH t AS (SELECT clock_timestamp() AS now)
     SELECT t.now,
            a.start_at <= t.now AS started,
            t.now < a.end_at AS before_end,
            (SELECT b.amount_paise FROM bids b WHERE b.id = a.l1_bid_id) AS l1_paise,
            COALESCE(i.used_at IS NOT NULL, false) AS invited,
            COALESCE(${ELIGIBLE_SQL}, false) AS eligible,
            COALESCE(i.rules_accepted_at IS NOT NULL AND i.tc_version_accepted = a.tc_version, false) AS rules_ok,
            pt.best_paise AS own_best
       FROM auctions a CROSS JOIN t
       LEFT JOIN invitations i ON i.auction_id = a.id AND i.seller_id = $2
       LEFT JOIN seller_profiles p ON p.seller_id = $2 AND p.buyer_id = a.buyer_id
       LEFT JOIN participants pt ON pt.auction_id = a.id AND pt.seller_id = $2
      WHERE a.id = $1`,
    [auctionId, sellerId],
  );
  const row = r.rows[0];
  if (!row) throw new Error('locked auction row not visible');
  return row;
}

/**
 * AR-9, AR-10: access and timing, first failing check or null. A Scheduled Private auction past its
 * start is promoted by the bid (lazy start); a Listed one never is: only the sweeper's start check may
 * move it, so Scheduled Listed and Waiting answer `not_started` (FR-78, SEC-100).
 */
export function checkEligibility(
  auction: Pick<LockedAuction, 'state' | 'visibility'>,
  view: Pick<BidderView, 'invited' | 'eligible' | 'rules_ok' | 'started' | 'before_end'>,
): BidRejectReason | null {
  if (!view.invited) return 'not_invited';
  if (!view.eligible) return 'not_approved';
  if (!view.rules_ok) return 'rules_not_accepted';
  if (auction.state === 'cancelled') return 'cancelled';
  if (auction.state === 'draft' || auction.state === 'waiting') return 'not_started';
  if (auction.state !== 'scheduled' && auction.state !== 'live') return 'ended';
  if (auction.state === 'scheduled' && auction.visibility === 'listed') return 'not_started';
  if (!view.started) return 'not_started';
  if (!view.before_end) return 'ended';
  return null;
}

async function acceptBid(
  client: pg.PoolClient,
  actor: Actor,
  bid: BidInput,
  auction: LockedAuction,
  view: BidderView,
): Promise<BidOutcome> {
  const seq = Number(auction.seq) + 1;
  const l1Paise = toPaise(view.l1_paise);
  const l1Changed = l1Paise === null || bid.amountPaise < l1Paise;

  const inserted = await client.query<{ id: Id }>(
    `INSERT INTO bids (auction_id, seller_id, amount_paise, seq, request_id, accepted_at)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [bid.auctionId, actor.userId, bid.amountPaise, seq, bid.requestId, view.now],
  );
  const bidId = inserted.rows[0]?.id;
  if (!bidId) throw new Error('bid insert returned no id');

  await client.query(
    `INSERT INTO participants (auction_id, seller_id, best_bid_id, best_paise, best_seq)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (auction_id, seller_id) DO UPDATE
       SET best_bid_id = EXCLUDED.best_bid_id, best_paise = EXCLUDED.best_paise, best_seq = EXCLUDED.best_seq`,
    [bid.auctionId, actor.userId, bidId, bid.amountPaise, seq],
  );

  const extension = applyExtension({
    now: view.now, endAt: auction.end_at, extCount: auction.ext_count, l1Changed,
  });
  const addMs = extension.endAt.getTime() - auction.end_at.getTime();
  const updated = await client.query<{ end_at: Date }>(
    `UPDATE auctions
        SET seq = $2, state = 'live',
            l1_bid_id = CASE WHEN $3::boolean THEN $4::uuid ELSE l1_bid_id END,
            end_at = end_at + $5::bigint * interval '1 millisecond',
            ext_count = $6
      WHERE id = $1 RETURNING end_at`,
    [bid.auctionId, seq, l1Changed, bidId, addMs, extension.extCount],
  );

  const ip = isIP(actor.ip) ? actor.ip : null;
  await writeAudit(client, {
    type: 'bid_accepted', auctionId: bid.auctionId, actorUserId: actor.userId, ip,
    data: { bidId, sellerId: actor.userId, amountPaise: bid.amountPaise, seq, requestId: bid.requestId, l1Changed },
  });
  if (extension.extCount !== auction.ext_count) {
    await writeAudit(client, {
      type: 'auction_extended', auctionId: bid.auctionId, actorUserId: null, ip: null,
      data: {
        bidId, seq, extCount: extension.extCount,
        previousEndAt: auction.end_at.toISOString(),
        endAt: updated.rows[0]?.end_at.toISOString() ?? null,
      },
    });
  }
  return { accepted: true, seq, serverTime: view.now.toISOString(), amountPaise: bid.amountPaise };
}

async function storeOutcome(client: pg.PoolClient, actor: Actor, bid: BidInput, outcome: BidOutcome) {
  await client.query(
    `INSERT INTO bid_requests (request_id, auction_id, seller_id, outcome) VALUES ($1, $2, $3, $4)`,
    [bid.requestId, bid.auctionId, actor.userId, JSON.stringify(outcome)],
  );
}

/** `fresh` is true only when this call committed a new bid (replays do not broadcast again). */
interface TxResult { outcome: BidOutcome; fresh: boolean }

async function runBidTransaction(client: pg.PoolClient, actor: Actor, bid: BidInput): Promise<TxResult> {
  // 1. Lock first. Nothing is read before this, so every later read sees the previous holder's commit.
  const locked = await client.query<LockedAuction>(
    `SELECT buyer_id, state, visibility, ceiling_paise, step_paise, seq, end_at, ext_count, tc_version
       FROM auctions WHERE id = $1 FOR UPDATE`,
    [bid.auctionId],
  );
  const auction = locked.rows[0];
  // Unknown auction: same answer as "not invited", so existence is not revealed (nothing to store).
  if (!auction) return { outcome: reject('not_invited', await dbNow(client)), fresh: false };

  // 2. Idempotency, checked under the lock so concurrent retries see the first result (AR-11).
  const stored = await findRequest(client, bid.requestId);
  if (stored) return { outcome: replay(stored, actor, bid, await dbNow(client)), fresh: false };

  // 3. Eligibility, timing and price rules against the DB clock read after the lock.
  const view = await readBidderView(client, bid.auctionId, actor.userId);
  let outcome: BidOutcome;
  const ineligible = checkEligibility(auction, view);
  if (ineligible) {
    outcome = reject(ineligible, view.now);
  } else {
    const context = {
      ceilingPaise: Number(auction.ceiling_paise),
      stepPaise: Number(auction.step_paise),
      ownBestPaise: toPaise(view.own_best),
      l1Paise: toPaise(view.l1_paise),
    };
    const priceRejection = validateBid({ ...context, amountPaise: bid.amountPaise, confirmedUnusual: bid.confirmedUnusual });
    outcome = priceRejection
      ? reject(priceRejection, view.now, nextValidBid(context))
      : await acceptBid(client, actor, bid, auction, view);
  }

  // 4. Every outcome is stored so a retry returns it unchanged.
  await storeOutcome(client, actor, bid, outcome);
  return { outcome, fresh: outcome.accepted };
}

/**
 * Places one bid. Returns the outcome (accepted or a rejection reason). Throws only when the
 * database fails; then nothing was committed and the caller reports `service_unavailable`.
 * `deps.onCommit` runs after a committed accepted bid, for the broadcast.
 */
export const placeBid: PlaceBid = async (deps, actor, bid) => {
  if (!isValidInput(actor, bid)) return reject('invalid_input', new Date());

  let result: TxResult;
  try {
    result = await withTransaction(deps.pool, (client) => runBidTransaction(client, actor, bid));
  } catch (err) {
    // The same request id committed meanwhile on another auction row (different lock): replay it.
    if ((err as { code?: unknown }).code !== UNIQUE_VIOLATION) throw err;
    const stored = await findRequest(deps.pool, bid.requestId);
    if (!stored) throw err;
    return replay(stored, actor, bid, await dbNow(deps.pool));
  }

  if (result.fresh) {
    try {
      deps.onCommit(bid.auctionId);
    } catch {
      // The hook must not undo or hide a committed bid; the context logs listener failures.
    }
  }
  return result.outcome;
};
