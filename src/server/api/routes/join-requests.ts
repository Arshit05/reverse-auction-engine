// L03 (rev 9, ARCH 16.6, FR-76, FR-77): seller join requests on Listed auctions and the owner's decisions.
// A request grants nothing; approval inserts an accepted invitation (kind 'request') for this auction only
// (SEC-098). No path here reads seller_profiles for eligibility or writes it at all (SEC-097, SEC-099).
// Paths are relative to /api.
import { Router, type Request, type Response } from 'express';
import type pg from 'pg';
import { emptyBodySchema, idSchema, joinRequestSchema, rejectRequestSchema } from '../../../shared/schemas.ts';
import type {
  ApprovalStatus, AuctionState, BuyerJoinRequest, BuyerJoinRequestList, ErrorCode, Id, JoinRequestProfile,
  JoinRequestStatus, SellerJoinRequest, SellerJoinRequestList, UserNotification, Visibility,
} from '../../../shared/types.ts';
import { writeAudit } from '../../audit.ts';
import { requireAuctionAccess, requireRole } from '../../auth/guards.ts';
import { currentUser } from '../../auth/session.ts';
import type { AppContext } from '../../context.ts';
import { withTransaction } from '../../db.ts';
import { isValidReason } from '../../engine/cancel.ts';
import { addNotifications, dedupeKeys } from '../../notifications.ts';
import { LISTED_LEAD } from './auctions.ts';
import { iso, parseInput, sendError } from '../http.ts';
import type { ProfileData } from '../../queries.ts';

export const MAX_REQUESTS_PER_AUCTION = 200; // SEC-104
export const REQUESTS_FULL_MESSAGE = 'This auction is not accepting more requests.';
const MAX_OWN_REQUESTS = 100; // newest first; the per-seller limits keep real lists far shorter

type Db = Pick<pg.ClientBase, 'query'>;

/** 409 outcomes of a request create; each counts toward the per-seller limit (SEC-104). */
type CreateConflict = 'requests_closed' | 'already_invited' | 'already_requested' | 'requests_full';
type CreateOutcome =
  | { error: 'not_found' | 'profile_required' | CreateConflict }
  | { error: null; requestId: Id; pushes: UserNotification[] };

interface LockedListing { buyer_id: Id; state: AuctionState; visibility: Visibility; product: string }

/** Request create under the auction lock (SEC-097): re-checks, copies details, notifies, audits. */
async function createJoinRequest(
  client: Db, auctionId: Id, sellerId: Id, body: { profile?: ProfileData }, ip: string | undefined,
): Promise<CreateOutcome> {
  const locked = await client.query<LockedListing>(
    'SELECT buyer_id, state, visibility, product FROM auctions WHERE id = $1 FOR UPDATE', [auctionId],
  );
  const auction = locked.rows[0];
  // Unknown, Private and draft give the same 404 as each other (SEC-096).
  if (!auction || auction.visibility !== 'listed' || auction.state === 'draft') return { error: 'not_found' };
  const clock = await client.query<{ open: boolean }>( // DB clock after the lock (SEC-100)
    'SELECT clock_timestamp() < start_at - $2::interval AS open FROM auctions WHERE id = $1', [auctionId, LISTED_LEAD],
  );
  if (auction.state !== 'scheduled' || !clock.rows[0]?.open) return { error: 'requests_closed' };
  const invited = await client.query(
    'SELECT 1 FROM invitations WHERE auction_id = $1 AND seller_id = $2 AND used_at IS NOT NULL', [auctionId, sellerId],
  );
  if (invited.rows.length > 0) return { error: 'already_invited' };
  const earlier = await client.query('SELECT 1 FROM join_requests WHERE auction_id = $1 AND seller_id = $2', [
    auctionId, sellerId,
  ]);
  if (earlier.rows.length > 0) return { error: 'already_requested' }; // also after a rejection (FR-76)
  const count = await client.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM join_requests WHERE auction_id = $1', [auctionId],
  );
  if ((count.rows[0]?.n ?? 0) >= MAX_REQUESTS_PER_AUCTION) return { error: 'requests_full' };

  let profile = body.profile;
  if (!profile) {
    // Copy only from an approved pair, so a verified seller is not asked again (FR-76). Grants nothing.
    const pair = await client.query<{ company_name: string; gstin: string; contact_name: string; contact_phone: string }>(
      `SELECT company_name, gstin, contact_name, contact_phone FROM seller_profiles
        WHERE seller_id = $1 AND buyer_id = $2 AND status = 'approved'`,
      [sellerId, auction.buyer_id],
    );
    const row = pair.rows[0];
    if (!row) return { error: 'profile_required' };
    profile = { companyName: row.company_name, gstin: row.gstin, contactName: row.contact_name, contactPhone: row.contact_phone };
  }
  const inserted = await client.query<{ id: Id }>(
    `INSERT INTO join_requests (auction_id, seller_id, company_name, gstin, contact_name, contact_phone)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [auctionId, sellerId, profile.companyName, profile.gstin, profile.contactName, profile.contactPhone],
  );
  const requestId = inserted.rows[0]!.id;
  const pushes = await addNotifications(client, [{
    userId: auction.buyer_id, type: 'join_request_received', auctionId, params: { product: auction.product },
    dedupeKey: dedupeKeys.requestIn(requestId),
  }]);
  await writeAudit(client, {
    type: 'join_requested', auctionId, actorUserId: sellerId, ip,
    data: { requestId, sellerId, profileEvent: body.profile ? 'submitted' : 'copied_from_pair' },
  });
  return { error: null, requestId, pushes };
}

export interface OwnRequestRow {
  auction_id: Id;
  display_name: string | null;
  product: string;
  qty: number;
  unit: string;
  start_at: Date;
  duration_min: number;
  status: JoinRequestStatus;
  reject_reason: string | null;
  state: AuctionState;
}

export function sellerAuctionStatus(state: AuctionState): SellerJoinRequest['auctionStatus'] {
  if (state === 'scheduled' || state === 'draft') return 'open';
  if (state === 'waiting') return 'waiting_new_time';
  if (state === 'cancelled') return 'cancelled';
  return 'started';
}

/** Seller's own view (ARCH 16.6): lapsed shows as not approved with no reason; no counts, no cancel reason. */
export function sellerJoinRequest(row: OwnRequestRow): SellerJoinRequest {
  const status = row.status === 'requested' || row.status === 'approved' ? row.status : 'not_approved';
  return {
    auctionId: row.auction_id,
    buyerName: row.display_name ?? 'A buyer',
    product: row.product,
    qty: row.qty,
    unit: row.unit,
    startAt: iso(row.start_at),
    durationMin: row.duration_min,
    status,
    rejectReason: row.status === 'rejected' ? row.reject_reason : null,
    auctionStatus: sellerAuctionStatus(row.state),
  };
}

export interface OwnerRequestRow {
  id: Id;
  status: JoinRequestStatus;
  created_at: Date;
  decided_at: Date | null;
  reject_reason: string | null;
  already_invited: boolean;
  pair_status: ApprovalStatus | null;
  company_name: string;
  gstin: string;
  contact_name: string;
  contact_phone: string;
}

/** Owner view (SEC-099): the request's own details plus pair status for information; no seller email or id. */
export function buyerJoinRequest(row: OwnerRequestRow): BuyerJoinRequest {
  const profile: JoinRequestProfile = {
    companyName: row.company_name, gstin: row.gstin, contactName: row.contact_name, contactPhone: row.contact_phone,
  };
  return {
    id: row.id,
    status: row.status,
    createdAt: iso(row.created_at),
    decidedAt: row.decided_at ? iso(row.decided_at) : null,
    rejectReason: row.reject_reason,
    alreadyInvited: row.already_invited,
    pairStatus: row.pair_status,
    profile,
  };
}

type Decision = { kind: 'approve' } | { kind: 'reject'; reason: string };
type DecideOutcome =
  | { error: Extract<ErrorCode, 'forbidden' | 'not_found' | 'decision_closed' | 'already_decided'> }
  | { error: null; sellerId: Id; pushes: UserNotification[] };

/**
 * Approve or reject under the auction lock (ARCH 16.5/16.6, SEC-099). Allowed while Scheduled before
 * start_at (DB clock) or while Waiting. Approval adds the accepted request invitation in the same commit.
 */
async function decideJoinRequest(
  client: Db, auctionId: Id, requestId: Id, buyerId: Id, decision: Decision, ip: string | undefined,
): Promise<DecideOutcome> {
  const locked = await client.query<{ buyer_id: Id; state: AuctionState; product: string }>(
    'SELECT buyer_id, state, product FROM auctions WHERE id = $1 FOR UPDATE', [auctionId],
  );
  const auction = locked.rows[0];
  if (!auction) return { error: 'not_found' };
  if (auction.buyer_id !== buyerId) return { error: 'forbidden' };
  const found = await client.query<{ seller_id: Id; status: JoinRequestStatus }>(
    'SELECT seller_id, status FROM join_requests WHERE id = $1 AND auction_id = $2', [requestId, auctionId],
  );
  const request = found.rows[0];
  if (!request) return { error: 'not_found' }; // includes a request of another auction
  const clock = await client.query<{ before: boolean }>(
    'SELECT clock_timestamp() < start_at AS before FROM auctions WHERE id = $1', [auctionId],
  );
  const open = (auction.state === 'scheduled' && clock.rows[0]?.before === true) || auction.state === 'waiting';
  if (!open) return { error: 'decision_closed' };
  if (request.status !== 'requested') return { error: 'already_decided' };

  const sellerId = request.seller_id;
  if (decision.kind === 'approve') {
    // A seller who claimed an invite link meanwhile keeps that invitation (ARCH 16.5).
    await client.query(
      `INSERT INTO invitations (auction_id, seller_id, kind, used_at, expires_at)
       VALUES ($1, $2, 'request', clock_timestamp(), clock_timestamp())
       ON CONFLICT (auction_id, seller_id) DO NOTHING`,
      [auctionId, sellerId],
    );
  }
  await client.query(
    `UPDATE join_requests SET status = $2, reject_reason = $3, decided_at = clock_timestamp(), decided_by = $4
      WHERE id = $1`,
    [requestId, decision.kind === 'approve' ? 'approved' : 'rejected',
      decision.kind === 'reject' ? decision.reason : null, buyerId],
  );
  if (decision.kind === 'approve') await client.query('UPDATE auctions SET seq = seq + 1 WHERE id = $1', [auctionId]);
  await writeAudit(client, {
    type: decision.kind === 'approve' ? 'join_request_approved' : 'join_request_rejected',
    auctionId, actorUserId: buyerId, ip,
    data: decision.kind === 'approve' ? { requestId, sellerId } : { requestId, sellerId, reason: decision.reason },
  });
  const pushes = await addNotifications(client, [{
    userId: sellerId, auctionId, params: { product: auction.product },
    type: decision.kind === 'approve' ? 'join_request_approved' : 'join_request_rejected',
    dedupeKey: dedupeKeys.requestOut(requestId),
  }]);
  return { error: null, sellerId, pushes };
}

export function joinRequestsRouter(ctx: AppContext): Router {
  const router = Router();
  const { pool } = ctx;

  // API: POST /api/auctions/:id/join-requests
  router.post('/auctions/:id/join-requests', requireRole('seller'), async (req, res) => {
    const auctionId = String(req.params.id);
    if (!idSchema.safeParse(auctionId).success) return sendError(res, 'not_found');
    const parsed = parseInput(joinRequestSchema, req.body);
    if (!parsed.ok) return void res.status(400).json(parsed.error);
    const user = currentUser(req)!;
    // Reserved before the work so concurrent calls stay within the limit. 201 and 409 count; 400, 404 and
    // failures are given back (SEC-104).
    const refund = ctx.limits.joinRequests.reserve(user.id);
    if (!refund) return sendError(res, 'rate_limited');
    const outcome = await withTransaction(pool, (client) =>
      createJoinRequest(client, auctionId, user.id, parsed.data, req.ip)).catch((err: unknown) => {
      refund();
      throw err;
    });
    if (outcome.error === 'not_found' || outcome.error === 'profile_required') refund();
    if (outcome.error === 'not_found') return sendError(res, 'not_found');
    if (outcome.error === 'profile_required') return sendError(res, 'invalid_input', { profile: 'profile_required' });
    if (outcome.error === 'requests_full') return sendError(res, 'requests_full', undefined, REQUESTS_FULL_MESSAGE);
    if (outcome.error) return sendError(res, outcome.error);
    ctx.logger.info({ requestId: outcome.requestId, auctionId }, 'join_request_created');
    ctx.notify(outcome.pushes);
    res.status(201).json({ status: 'requested' });
  });

  // API: GET /api/join-requests
  router.get('/join-requests', requireRole('seller'), async (req, res) => {
    const user = currentUser(req)!;
    const r = await pool.query<OwnRequestRow>(
      `SELECT r.auction_id, u.display_name, a.product, a.qty, a.unit, a.start_at, a.duration_min,
              r.status, r.reject_reason, a.state
         FROM join_requests r
         JOIN auctions a ON a.id = r.auction_id
         JOIN users u ON u.id = a.buyer_id
        WHERE r.seller_id = $1
        ORDER BY r.created_at DESC, r.id DESC
        LIMIT $2`,
      [user.id, MAX_OWN_REQUESTS],
    );
    res.set('Cache-Control', 'no-store');
    res.json({ requests: r.rows.map(sellerJoinRequest) } satisfies SellerJoinRequestList);
  });

  const owner = requireAuctionAccess(pool, ['buyer']);

  // API: GET /api/auctions/:id/requests
  router.get('/auctions/:id/requests', owner, async (req, res) => {
    const r = await pool.query<OwnerRequestRow>(
      `SELECT r.id, r.status, r.created_at, r.decided_at, r.reject_reason,
              r.company_name, r.gstin, r.contact_name, r.contact_phone, p.status AS pair_status,
              EXISTS (SELECT 1 FROM invitations i WHERE i.auction_id = r.auction_id AND i.seller_id = r.seller_id
                        AND i.kind <> 'request' AND i.used_at IS NOT NULL) AS already_invited
         FROM join_requests r
         JOIN auctions a ON a.id = r.auction_id
         LEFT JOIN seller_profiles p ON p.seller_id = r.seller_id AND p.buyer_id = a.buyer_id
        WHERE r.auction_id = $1
        ORDER BY r.created_at, r.id`,
      [String(req.params.id)],
    );
    res.set('Cache-Control', 'no-store');
    res.json({ requests: r.rows.map(buyerJoinRequest) } satisfies BuyerJoinRequestList);
  });

  const decide = (kind: Decision['kind']) => async (req: Request, res: Response) => {
    const requestId = idSchema.safeParse(req.params.requestId);
    if (!requestId.success) return sendError(res, 'not_found');
    let decision: Decision = { kind: 'approve' };
    if (kind === 'approve') {
      const parsed = parseInput(emptyBodySchema, req.body);
      if (!parsed.ok) return void res.status(400).json(parsed.error);
    } else {
      const parsed = parseInput(rejectRequestSchema, req.body);
      if (!parsed.ok) return void res.status(400).json(parsed.error);
      // Code points, as the DB CHECK counts them (non-BMP text).
      if (!isValidReason(parsed.data.reason)) return sendError(res, 'invalid_input', { reason: 'reason_length' });
      decision = { kind: 'reject', reason: parsed.data.reason };
    }
    const buyer = currentUser(req)!;
    const auctionId = String(req.params.id);
    const outcome = await withTransaction(pool, (client) =>
      decideJoinRequest(client, auctionId, requestId.data, buyer.id, decision, req.ip));
    if (outcome.error) return sendError(res, outcome.error);
    ctx.logger.info({ requestId: requestId.data, auctionId, decision: kind }, 'join_request_decided');
    if (kind === 'approve') ctx.onCommit(auctionId);
    ctx.notify(outcome.pushes);
    res.status(204).end();
  };

  // API: POST /api/auctions/:id/requests/:requestId/approve
  router.post('/auctions/:id/requests/:requestId/approve', owner, decide('approve'));
  // API: POST /api/auctions/:id/requests/:requestId/reject
  router.post('/auctions/:id/requests/:requestId/reject', owner, decide('reject'));
  return router;
}
