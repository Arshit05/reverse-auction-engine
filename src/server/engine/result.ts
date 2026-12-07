// T11: result views (FR-16 buyer result, FR-60 seller result, PRD 3.4 table, ARCH section 7).
// One consistent read per auction (loadResultData), then one allow-list builder per view.
// Builders copy named fields only; DB rows are never spread into a payload (SEC-030).
// Rank is the price ranking at close (AR-4); bids stop at close, so participants hold it unchanged.
import type pg from 'pg';
import type { Paise } from '../../shared/money.ts';
import { rankStandings, sellerVisibleState } from '../../shared/rules.ts';
import { idSchema } from '../../shared/schemas.ts';
import type {
  AuctionState, AwardKind, AwardView, BuyerResult, Id, SellerResult,
} from '../../shared/types.ts';
import { detailSql, ELIGIBLE_SQL } from '../api/setup-db.ts';

/** States with a result. Closed is transient and never stored. */
export const RESULT_STATES: readonly AuctionState[] = ['awarded', 'no_bids', 'reserve_not_met', 'cancelled'];

interface AuctionRow {
  id: Id;
  buyer_id: Id;
  product: string;
  qty: number;
  unit: string;
  delivery_terms: string;
  state: AuctionState;
  start_at: Date;
  end_at: Date;
  ceiling_paise: string;
  reserve_paise: string | null;
  cancel_reason: string | null;
  override_deadline: Date | null;
  overridden: boolean;
  current_award_id: Id | null;
  now: Date;
}
interface AwardRow {
  id: Id;
  seller_id: Id;
  amount_paise: string;
  kind: AwardKind;
  reason: string | null;
  created_at: Date;
  company_name: string | null;
}
interface StandingRow {
  seller_id: Id;
  best_paise: string;
  best_seq: string;
  approved: boolean;
  company_name: string | null;
}

/** Everything both result views need, read at one point in time. Server-side only. */
export interface ResultData {
  auction: AuctionRow;
  awards: AwardRow[];
  standings: {
    sellerId: Id; bestPaise: Paise; bestSeq: number; rank: number; approved: boolean; companyName: string | null;
  }[];
}

type Db = Pick<pg.ClientBase, 'query'>;

/**
 * Joins for one seller (`sellerCol`) of this auction ($1, buyer $2): invitation `i`, pair `p` and the
 * approved request `r`. `detailSql` picks whose details are shown (ARCH 16.4a).
 */
const participantJoins = (sellerCol: string) => `
       LEFT JOIN invitations i ON i.auction_id = $1 AND i.seller_id = ${sellerCol}
       LEFT JOIN seller_profiles p ON p.seller_id = ${sellerCol} AND p.buyer_id = $2
       LEFT JOIN join_requests r ON r.auction_id = $1 AND r.seller_id = ${sellerCol} AND r.status = 'approved'`;
const COMPANY_SQL = detailSql('company_name');

async function readAll(db: Db, auctionId: Id): Promise<ResultData | null> {
  const a = await db.query<AuctionRow>(
    `SELECT id, buyer_id, product, qty, unit, delivery_terms, state, start_at, end_at, ceiling_paise,
            reserve_paise, cancel_reason, override_deadline, overridden, current_award_id,
            clock_timestamp() AS now
       FROM auctions WHERE id = $1`,
    [auctionId],
  );
  const auction = a.rows[0];
  if (!auction) return null;
  const awards = await db.query<AwardRow>(
    `SELECT w.id, w.seller_id, w.amount_paise, w.kind, w.reason, w.created_at, ${COMPANY_SQL} AS company_name
       FROM awards w ${participantJoins('w.seller_id')}
      WHERE w.auction_id = $1 ORDER BY w.created_at, w.kind`,
    [auctionId, auction.buyer_id],
  );
  const standings = await db.query<StandingRow>(
    `SELECT pt.seller_id, pt.best_paise, pt.best_seq, COALESCE(${ELIGIBLE_SQL}, false) AS approved,
            ${COMPANY_SQL} AS company_name
       FROM participants pt ${participantJoins('pt.seller_id')}
      WHERE pt.auction_id = $1`,
    [auctionId, auction.buyer_id],
  );
  const extra = new Map(standings.rows.map((s) => [s.seller_id, s]));
  const ranked = rankStandings(standings.rows.map((s) => ({
    sellerId: s.seller_id, bestPaise: Number(s.best_paise), bestSeq: Number(s.best_seq),
  })));
  return {
    auction,
    awards: awards.rows,
    standings: ranked.map((s) => ({
      ...s, approved: extra.get(s.sellerId)?.approved ?? false, companyName: extra.get(s.sellerId)?.company_name ?? null,
    })),
  };
}

/** Read-only REPEATABLE READ: awards, state and ranking describe the same committed state. No locks. */
export async function loadResultData(pool: pg.Pool, auctionId: Id): Promise<ResultData | null> {
  if (!idSchema.safeParse(auctionId).success) return null;
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const data = await readAll(client, auctionId);
    await client.query('COMMIT');
    return data;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {
      broken = true;
    });
    throw err;
  } finally {
    client.release(broken);
  }
}

export function hasResult(data: ResultData): boolean {
  return RESULT_STATES.includes(data.auction.state);
}

function terms(a: AuctionRow) {
  return {
    id: a.id,
    product: a.product,
    qty: a.qty,
    unit: a.unit,
    deliveryTerms: a.delivery_terms,
    startAt: a.start_at.toISOString(),
    endAt: a.end_at.toISOString(),
  };
}

function awardView(w: AwardRow): AwardView {
  return {
    sellerId: w.seller_id,
    companyName: w.company_name ?? '',
    amountPaise: Number(w.amount_paise),
    kind: w.kind,
    reason: w.reason,
    createdAt: w.created_at.toISOString(),
  };
}

const autoAward = (data: ResultData) => data.awards.find((w) => w.kind === 'auto');
const currentAward = (data: ResultData) => data.awards.find((w) => w.id === data.auction.current_award_id);

/** The override window is open: Awarded, not overridden, DB clock before the deadline (PRD 3.4 rules 1-3). */
export function overrideOpen(data: ResultData): boolean {
  const a = data.auction;
  return a.state === 'awarded' && !a.overridden && a.override_deadline !== null
    && a.now.getTime() < a.override_deadline.getTime();
}

/**
 * FR-16: the owning buyer's result. `award` is the current award, `originalAward` the automatic
 * award once overridden (else null). `candidates` are the eligible override targets (PRD 3.4 rule 4)
 * while the window is open, else empty. Null if the auction has no result yet.
 */
export function buyerResult(data: ResultData): BuyerResult | null {
  if (!hasResult(data)) return null;
  const a = data.auction;
  const current = currentAward(data);
  const auto = autoAward(data);
  const reserve = a.reserve_paise === null ? null : Number(a.reserve_paise);
  const candidates = overrideOpen(data) && current
    ? data.standings
      .filter((s) => s.sellerId !== current.seller_id && s.approved && (reserve === null || s.bestPaise <= reserve))
      .map((s) => ({ sellerId: s.sellerId, companyName: s.companyName ?? '', bestPaise: s.bestPaise, rank: s.rank }))
    : [];
  return {
    auction: { ...terms(a), state: a.state },
    award: current ? awardView(current) : null,
    originalAward: a.overridden && auto ? awardView(auto) : null,
    savingsPaise: current ? Number(a.ceiling_paise) - Number(current.amount_paise) : null,
    overrideDeadline: a.state === 'awarded' && a.override_deadline ? a.override_deadline.toISOString() : null,
    overridden: a.overridden,
    candidates,
  };
}

/**
 * FR-60 and the PRD 3.4 table: one seller's own result. Never carries other identities or prices,
 * the reserve, the override reason or a reserve-related state name (SEC-031, PRD rev 4).
 * No Bids and Reserve Price Not Met produce the same payload: "Closed, no winner", no rank.
 */
export function sellerResult(data: ResultData, sellerId: Id): SellerResult | null {
  if (!hasResult(data)) return null;
  const a = data.auction;
  const own = data.standings.find((s) => s.sellerId === sellerId);
  const bidPlaced = own !== undefined;
  const result: SellerResult = {
    auction: { ...terms(a), state: sellerVisibleState(a.state) },
    outcome: 'no_winner',
    rank: null,
    bidPlaced,
    changeableUntil: null,
    changedAt: null,
    wonBySelection: false,
    cancelReason: null,
  };
  if (a.state === 'cancelled') return { ...result, outcome: 'cancelled', cancelReason: a.cancel_reason };
  if (a.state !== 'awarded') return result; // no_bids and reserve_not_met look the same

  const current = currentAward(data);
  const auto = autoAward(data);
  const override = a.overridden ? data.awards.find((w) => w.kind === 'override') : undefined;
  const won = current?.seller_id === sellerId;
  return {
    ...result,
    outcome: won ? 'won' : 'not_won',
    rank: own?.rank ?? null,
    changeableUntil: bidPlaced && overrideOpen(data) && a.override_deadline ? a.override_deadline.toISOString() : null,
    changedAt: override && auto?.seller_id === sellerId ? override.created_at.toISOString() : null,
    wonBySelection: won && override !== undefined,
  };
}
