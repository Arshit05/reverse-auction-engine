// L03 (rev 9, ARCH 16.6, 16.8): seller listing of Listed auctions, buyer business name, reschedule from
// Waiting. Paths are relative to /api.
import { Router } from 'express';
import { accountUpdateSchema, rescheduleSchema } from '../../../shared/schemas.ts';
import type { AuctionState, Id, ListingItem, ListingList, ListingMyStatus, UserNotification } from '../../../shared/types.ts';
import { writeAudit } from '../../audit.ts';
import { requireAuctionAccess, requireRole } from '../../auth/guards.ts';
import { currentUser } from '../../auth/session.ts';
import type { AppContext } from '../../context.ts';
import { withTransaction } from '../../db.ts';
import { addNotifications, dedupeKeys, listedAudience } from '../../notifications.ts';
import { LISTED_LEAD, lockBuyer } from './auctions.ts';
import { iso, parseInput, sendError } from '../http.ts';

export const MAX_LISTINGS = 50;

export interface ListingRow {
  id: Id;
  display_name: string | null;
  product: string;
  qty: number;
  unit: string;
  start_at: Date;
  duration_min: number;
  requests_close_at: Date;
  my_invite: string | null;
  my_request: string | null;
}

/** ARCH 16.8: the caller's own relation to a listing. An approved request also has an invitation (kind request). */
export function listingStatus(myInvite: string | null, myRequest: string | null): ListingMyStatus {
  if (myInvite === 'link') return 'invited';
  if (myRequest === 'requested' || myRequest === 'approved') return myRequest;
  if (myRequest === 'rejected' || myRequest === 'lapsed') return 'not_approved';
  return 'none';
}

/** The one mapping for listings: exactly the SEC-095 allow-list, never a spread row. */
export function sellerListing(row: ListingRow): ListingItem {
  return {
    auctionId: row.id,
    buyerName: row.display_name ?? 'A buyer', // publish guarantees a name; fallback never shows an email
    product: row.product,
    qty: row.qty,
    unit: row.unit,
    startAt: iso(row.start_at),
    durationMin: row.duration_min,
    requestsCloseAt: iso(row.requests_close_at),
    myStatus: listingStatus(row.my_invite, row.my_request),
  };
}

/** SEC-095: explicit columns, Listed and Scheduled and before the request cutoff (DB clock), soonest first. */
const LISTING_SQL = `
  SELECT a.id, u.display_name, a.product, a.qty, a.unit, a.start_at, a.duration_min,
         a.start_at - $2::interval AS requests_close_at,
         (SELECT i.kind FROM invitations i
           WHERE i.auction_id = a.id AND i.seller_id = $1 AND i.used_at IS NOT NULL) AS my_invite,
         (SELECT r.status FROM join_requests r WHERE r.auction_id = a.id AND r.seller_id = $1) AS my_request
    FROM auctions a JOIN users u ON u.id = a.buyer_id
   WHERE a.visibility = 'listed' AND a.state = 'scheduled'
     AND a.start_at - $2::interval > clock_timestamp()
   ORDER BY a.start_at, a.id
   LIMIT $3`;

/** Postgres unique_violation. */
const UNIQUE_VIOLATION = '23505';

export function listedRouter(ctx: AppContext): Router {
  const router = Router();
  const { pool } = ctx;

  // API: GET /api/listings
  router.get('/listings', requireRole('seller'), async (req, res) => {
    const user = currentUser(req)!;
    const r = await pool.query<ListingRow>(LISTING_SQL, [user.id, LISTED_LEAD, MAX_LISTINGS]);
    res.set('Cache-Control', 'no-store');
    res.json({ listings: r.rows.map(sellerListing) } satisfies ListingList);
  });

  // FR-74 / SEC-106: the buyer's business name. Normalised by the schema; uniqueness by the DB index.
  // API: PATCH /api/account
  router.patch('/account', requireRole('buyer'), async (req, res) => {
    const parsed = parseInput(accountUpdateSchema, req.body);
    if (!parsed.ok) return void res.status(400).json(parsed.error);
    const user = currentUser(req)!;
    // Reserved before the work so concurrent calls stay within the limit (SEC-104).
    const refund = ctx.limits.displayName.reserve(user.id);
    if (!refund) return sendError(res, 'rate_limited');
    const name = parsed.data.displayName;
    let outcome: 'set' | 'same';
    try {
      outcome = await withTransaction(pool, async (client) => {
        await lockBuyer(client, user.id);
        const cur = await client.query<{ display_name: string | null }>(
          'SELECT display_name FROM users WHERE id = $1', [user.id],
        );
        const previous = cur.rows[0]?.display_name ?? null;
        if (previous === name) return 'same' as const;
        await client.query('UPDATE users SET display_name = $2 WHERE id = $1', [user.id, name]);
        await writeAudit(client, {
          type: 'display_name_set', actorUserId: user.id, ip: req.ip, data: { previous, displayName: name },
        });
        return 'set' as const;
      });
    } catch (err) {
      if ((err as { code?: string }).code !== UNIQUE_VIOLATION) {
        refund();
        throw err;
      }
      // A taken name stays counted, so the limit also bounds name probing.
      return sendError(res, 'display_name_taken');
    }
    if (outcome === 'same') refund(); // nothing changed
    res.status(204).end();
  });

  // ARCH 16.6 / SEC-100: Waiting -> Scheduled with a new start > 15 min ahead by the DB clock.
  // API: POST /api/auctions/:id/reschedule
  router.post('/auctions/:id/reschedule', requireAuctionAccess(pool, ['buyer']), async (req, res) => {
    const parsed = parseInput(rescheduleSchema, req.body);
    if (!parsed.ok) return void res.status(400).json(parsed.error);
    const user = currentUser(req)!;
    const auctionId = String(req.params.id);
    type Outcome = 'forbidden' | 'conflict' | 'too_soon' | UserNotification[];
    const outcome = await withTransaction(pool, async (client): Promise<Outcome> => {
      const locked = await client.query<{ buyer_id: Id; state: AuctionState; product: string; start_at: Date }>(
        'SELECT buyer_id, state, product, start_at FROM auctions WHERE id = $1 FOR UPDATE', [auctionId],
      );
      const auction = locked.rows[0];
      if (!auction || auction.buyer_id !== user.id) return 'forbidden'; // owner re-checked under the lock
      if (auction.state !== 'waiting') return 'conflict';
      // DB clock, read after the lock (SEC-042, SEC-100); the client time is only the requested value.
      const lead = await client.query<{ ok: boolean }>(
        'SELECT $1::timestamptz > clock_timestamp() + $2::interval AS ok', [parsed.data.startAt, LISTED_LEAD],
      );
      if (!lead.rows[0]?.ok) return 'too_soon';
      const updated = await client.query<{ start_at: Date }>(
        `UPDATE auctions SET start_at = $2, end_at = $2::timestamptz + make_interval(mins => duration_min),
           state = 'scheduled', seq = seq + 1
         WHERE id = $1 RETURNING start_at`,
        [auctionId, parsed.data.startAt],
      );
      const startAt = updated.rows[0]!.start_at;
      await writeAudit(client, {
        type: 'auction_rescheduled', auctionId, actorUserId: user.id, ip: req.ip,
        data: { previousStartAt: iso(auction.start_at), startAt: iso(startAt) },
      });
      const sellers = await listedAudience(client, auctionId);
      return addNotifications(client, sellers.map((userId) => ({
        userId, type: 'auction_rescheduled' as const, auctionId,
        params: { product: auction.product, startAt: iso(startAt) },
        dedupeKey: dedupeKeys.rescheduled(auctionId, startAt),
      })));
    });
    if (outcome === 'too_soon') return sendError(res, 'invalid_input', { startAt: 'start_too_soon' });
    if (typeof outcome === 'string') return sendError(res, outcome);
    ctx.logger.info({ auctionId }, 'auction_rescheduled');
    ctx.onCommit(auctionId);
    ctx.notify(outcome);
    res.status(204).end();
  });

  return router;
}
