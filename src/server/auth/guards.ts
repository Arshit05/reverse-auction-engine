// Authorisation guards (SEC-010, SEC-014). Deny by default; ownership always comes from the DB.
import type { RequestHandler } from 'express';
import type pg from 'pg';
import { idSchema } from '../../shared/schemas.ts';
import type { ApiError, Id, Role } from '../../shared/types.ts';
import { currentUser, type SessionUser } from './session.ts';

export const requireAuth: RequestHandler = (req, res, next) => {
  if (currentUser(req)) return next();
  res.status(401).json({ error: 'unauthenticated' } satisfies ApiError);
};

export function requireRole(role: Role): RequestHandler {
  return (req, res, next) => {
    const user = currentUser(req);
    if (!user) return void res.status(401).json({ error: 'unauthenticated' } satisfies ApiError);
    if (user.role !== role) return void res.status(403).json({ error: 'forbidden' } satisfies ApiError);
    next();
  };
}

export type AuctionAccess = 'owner' | 'invited' | 'forbidden' | 'not_found';

/**
 * Buyer: owner of the auction, else 403 (404 if it does not exist).
 * Seller: holds an accepted invitation, else 404 so existence is not revealed.
 * Callers that act under the auction row lock must re-check inside the transaction (SEC-041).
 */
export async function checkAuctionAccess(
  db: Pick<pg.ClientBase, 'query'>,
  auctionId: Id,
  user: SessionUser,
): Promise<AuctionAccess> {
  if (!idSchema.safeParse(auctionId).success) return 'not_found';
  if (user.role === 'buyer') {
    const r = await db.query<{ buyer_id: Id }>('SELECT buyer_id FROM auctions WHERE id = $1', [auctionId]);
    const row = r.rows[0];
    if (!row) return 'not_found';
    return row.buyer_id === user.id ? 'owner' : 'forbidden';
  }
  if (user.role === 'seller') {
    const r = await db.query(
      `SELECT 1 FROM invitations WHERE auction_id = $1 AND seller_id = $2 AND used_at IS NOT NULL`,
      [auctionId, user.id],
    );
    return r.rows.length > 0 ? 'invited' : 'not_found';
  }
  return 'forbidden';
}

/**
 * Route guard for `/:id` auction routes. Sets `res.locals.auctionAccess` ('owner' or 'invited').
 * Pass `roles` to restrict further (e.g. ['buyer'] for owner-only actions).
 */
export function requireAuctionAccess(
  db: Pick<pg.ClientBase, 'query'>,
  roles: readonly Role[] = ['buyer', 'seller'],
): RequestHandler {
  return async (req, res, next) => {
    const user = currentUser(req);
    if (!user) return void res.status(401).json({ error: 'unauthenticated' } satisfies ApiError);
    if (!roles.includes(user.role)) return void res.status(403).json({ error: 'forbidden' } satisfies ApiError);
    const raw: unknown = req.params.id;
    const access = await checkAuctionAccess(db, typeof raw === 'string' ? raw : '', user);
    if (access === 'not_found') return void res.status(404).json({ error: 'not_found' } satisfies ApiError);
    if (access === 'forbidden') return void res.status(403).json({ error: 'forbidden' } satisfies ApiError);
    res.locals.auctionAccess = access;
    next();
  };
}
