// T08: filtered snapshots (ARCH section 6, FR-06, FR-07, FR-13, SEC-013, SEC-030..032).
// One consistent read per auction (loadAuctionData), then one allow-list builder per view.
// Builders copy named fields only; DB rows are never spread into a payload (SEC-030).
import type pg from 'pg';
import type { Paise } from '../../shared/money.ts';
import { nextValidBid, rankStandings, sellerVisibleState } from '../../shared/rules.ts';
import { idSchema } from '../../shared/schemas.ts';
import type {
  ApprovalStatus, AuctionState, BuyerSellerRow, BuyerSnapshot, FeedEntry, GetSnapshot, Id, Role,
  SellerRestrictedSnapshot, SellerSnapshot, Snapshot,
} from '../../shared/types.ts';
import { detailSql, ELIGIBLE_SQL, viaRequestSql } from '../api/setup-db.ts';

export const FEED_SIZE = 20;
/** Live price data (L1, gap, next valid, feed) is shown to sellers only while bidding is possible. */
const BIDDING_STATES: readonly AuctionState[] = ['scheduled', 'live'];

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
  ext_count: number;
  seq: string; // bigint
  ceiling_paise: string;
  reserve_paise: string | null;
  step_paise: string;
  cancel_reason: string | null;
  tc_version: string;
  l1_paise: string | null;
  now: Date;
}

interface InvitationRow {
  invitation_id: Id;
  seller_id: Id | null;
  accepted: boolean;
  active: boolean; // accepted, or the link is still valid
  rules_ok: boolean;
  // Both come from SQL (ELIGIBLE_SQL, ARCH 16.4a). Optional only for hand-built rows, which then
  // follow the invite-path rule that ELIGIBLE_SQL reduces to for link invitations.
  via_request?: boolean; // approved through a join request for this auction
  eligible?: boolean;
  status: ApprovalStatus | null; // the buyer-seller pair status (invite path)
  reject_reason: string | null;
  company_name: string | null;
  gstin: string | null;
  contact_name: string | null;
  contact_phone: string | null;
  email: string | null;
}

interface StandingRow { seller_id: Id; best_paise: string; best_seq: string }
interface FeedRow { amount_paise: string; accepted_at: Date }

/** Everything any view of one auction needs, read at one point in time. Server-side only. */
export interface AuctionData {
  auction: AuctionRow;
  invitations: InvitationRow[];
  standings: { sellerId: Id; bestPaise: Paise; bestSeq: number; rank: number }[];
  feed: FeedEntry[];
}

type Db = Pick<pg.ClientBase, 'query'>;
const num = (value: string): number => Number(value); // bigint columns are <= 10^13: safe integers
const numOrNull = (value: string | null): number | null => (value === null ? null : Number(value));

/** Participation status for this auction: eligible means approved; otherwise the pair status (ARCH 16.4a). */
export function participantStatus(i: Pick<InvitationRow, 'eligible' | 'status'>): ApprovalStatus {
  if (i.eligible ?? i.status === 'approved') return 'approved';
  return i.status === 'rejected' ? 'rejected' : 'pending';
}

async function readAll(db: Db, auctionId: Id): Promise<AuctionData | null> {
  const a = await db.query<AuctionRow>(
    `SELECT a.id, a.buyer_id, a.product, a.qty, a.unit, a.delivery_terms, a.state, a.start_at, a.end_at,
            a.ext_count, a.seq, a.ceiling_paise, a.reserve_paise, a.step_paise, a.cancel_reason, a.tc_version,
            (SELECT b.amount_paise FROM bids b WHERE b.id = a.l1_bid_id) AS l1_paise,
            clock_timestamp() AS now
       FROM auctions a WHERE a.id = $1`,
    [auctionId],
  );
  const auction = a.rows[0];
  if (!auction) return null;
  const invitations = await db.query<InvitationRow>(
    `SELECT i.id AS invitation_id, i.seller_id, i.used_at IS NOT NULL AS accepted,
            (i.used_at IS NOT NULL OR (i.revoked_at IS NULL AND i.expires_at > clock_timestamp())) AS active,
            COALESCE(i.rules_accepted_at IS NOT NULL AND i.tc_version_accepted = a.tc_version, false) AS rules_ok,
            ${viaRequestSql()} AS via_request,
            COALESCE(${ELIGIBLE_SQL}, false) AS eligible,
            p.status, p.reject_reason,
            -- Approved on a request: the details on that request, not an unapproved pair's (SEC-098).
            ${detailSql('company_name')} AS company_name, ${detailSql('gstin')} AS gstin,
            ${detailSql('contact_name')} AS contact_name, ${detailSql('contact_phone')} AS contact_phone,
            u.email
       FROM invitations i
       JOIN auctions a ON a.id = i.auction_id
       LEFT JOIN seller_profiles p ON p.seller_id = i.seller_id AND p.buyer_id = a.buyer_id
       LEFT JOIN join_requests r ON r.auction_id = i.auction_id AND r.seller_id = i.seller_id AND r.status = 'approved'
       LEFT JOIN users u ON u.id = i.seller_id
      WHERE i.auction_id = $1
      ORDER BY i.created_at, i.id`,
    [auctionId],
  );
  const standings = await db.query<StandingRow>(
    'SELECT seller_id, best_paise, best_seq FROM participants WHERE auction_id = $1',
    [auctionId],
  );
  const feed = await db.query<FeedRow>(
    'SELECT amount_paise, accepted_at FROM bids WHERE auction_id = $1 ORDER BY seq DESC LIMIT $2',
    [auctionId, FEED_SIZE],
  );
  return {
    auction,
    invitations: invitations.rows,
    standings: rankStandings(
      standings.rows.map((s) => ({ sellerId: s.seller_id, bestPaise: num(s.best_paise), bestSeq: num(s.best_seq) })),
    ),
    feed: feed.rows.map((f) => ({ amountPaise: num(f.amount_paise), at: f.accepted_at.toISOString() })),
  };
}

/**
 * Reads one auction in a read-only REPEATABLE READ transaction, so seq, ranking and feed all
 * describe the same committed state. Takes no row lock: bids are never blocked by a snapshot.
 */
export async function loadAuctionData(pool: pg.Pool, auctionId: Id): Promise<AuctionData | null> {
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

function base(data: AuctionData) {
  const a = data.auction;
  return {
    id: a.id,
    product: a.product,
    qty: a.qty,
    unit: a.unit,
    deliveryTerms: a.delivery_terms,
    startAt: a.start_at.toISOString(),
    endAt: a.end_at.toISOString(),
    seq: num(a.seq),
    serverTime: a.now.toISOString(),
    extCount: a.ext_count,
    cancelReason: a.cancel_reason,
  };
}

/** FR-07: the owning buyer's view. Seller details only for this auction's own invitations (SEC-032). */
export function buyerSnapshot(data: AuctionData): BuyerSnapshot {
  const a = data.auction;
  const ceilingPaise = num(a.ceiling_paise);
  const l1Paise = numOrNull(a.l1_paise);
  const sellers: BuyerSellerRow[] = data.invitations
    .filter((i) => i.active)
    .map((i) => {
      if (!i.accepted || i.seller_id === null) {
        return {
          invitationId: i.invitation_id, sellerId: null, companyName: null, gstin: null, contactName: null,
          contactPhone: null, email: null, status: 'invited', viaRequest: false, bestPaise: null, rank: null,
        };
      }
      const standing = data.standings.find((s) => s.sellerId === i.seller_id);
      return {
        invitationId: i.invitation_id,
        sellerId: i.seller_id,
        companyName: i.company_name,
        gstin: i.gstin,
        contactName: i.contact_name,
        contactPhone: i.contact_phone,
        email: i.email,
        status: participantStatus(i),
        viaRequest: i.via_request === true,
        bestPaise: standing?.bestPaise ?? null,
        rank: standing?.rank ?? null,
      };
    });
  return {
    ...base(data),
    view: 'buyer',
    state: a.state,
    ceilingPaise,
    reservePaise: numOrNull(a.reserve_paise),
    stepPaise: num(a.step_paise),
    l1Paise,
    savingsPaise: l1Paise === null ? null : ceilingPaise - l1Paise,
    approvedCount: sellers.filter((s) => s.status === 'approved').length,
    sellers,
  };
}

/**
 * FR-06: one seller's view, or null when the seller holds no accepted invitation or the auction is
 * still a draft. Pending/rejected sellers get no price, rank or feed fields (SEC-013). Never contains
 * other sellers' ids or details, or the reserve (SEC-031).
 */
export function sellerSnapshot(data: AuctionData, sellerId: Id): SellerSnapshot | SellerRestrictedSnapshot | null {
  const a = data.auction;
  if (a.state === 'draft') return null;
  const own = data.invitations.find((i) => i.accepted && i.seller_id === sellerId);
  if (!own) return null;
  const status = participantStatus(own);
  if (status !== 'approved') {
    return {
      ...base(data),
      view: 'seller_restricted',
      state: sellerVisibleState(a.state),
      approvalStatus: status,
      rejectReason: status === 'rejected' ? own.reject_reason : null,
      buyerId: a.buyer_id,
    };
  }

  const standing = data.standings.find((s) => s.sellerId === sellerId);
  const ownBestPaise = standing?.bestPaise ?? null;
  const ceilingPaise = num(a.ceiling_paise);
  const stepPaise = num(a.step_paise);
  const bidding = BIDDING_STATES.includes(a.state);
  const l1Paise = bidding ? numOrNull(a.l1_paise) : null;
  return {
    ...base(data),
    view: 'seller',
    state: sellerVisibleState(a.state),
    approvalStatus: 'approved',
    buyerId: a.buyer_id,
    rulesAccepted: own.rules_ok,
    tcVersion: a.tc_version,
    ceilingPaise,
    stepPaise,
    ownBestPaise,
    ownRank: standing?.rank ?? null,
    l1Paise,
    gapPaise: l1Paise !== null && ownBestPaise !== null ? ownBestPaise - l1Paise : null,
    nextValidPaise: bidding ? nextValidBid({ ceilingPaise, stepPaise, ownBestPaise, l1Paise }) : null,
    feed: bidding ? data.feed.map((f) => ({ amountPaise: f.amountPaise, at: f.at })) : [],
  };
}

/** The view for one user, or null when the user has no access (buyer: owner; seller: accepted invite). */
export function snapshotFor(data: AuctionData, user: { id: Id; role: Role }): Snapshot | null {
  if (user.role === 'buyer') return data.auction.buyer_id === user.id ? buyerSnapshot(data) : null;
  if (user.role === 'seller') return sellerSnapshot(data, user.id);
  return null;
}

/** HTTP snapshot and socket join. Needs only the user's id and role, so it also fits GetSnapshot. */
export async function getSnapshot(pool: pg.Pool, user: { id: Id; role: Role }, auctionId: Id): Promise<Snapshot | null> {
  const data = await loadAuctionData(pool, auctionId);
  return data ? snapshotFor(data, user) : null;
}
getSnapshot satisfies GetSnapshot;
