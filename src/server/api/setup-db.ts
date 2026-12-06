// Shared DB steps for invites and supplier verification (T05).
import type pg from 'pg';
import type { Id } from '../../shared/types.ts';

type Db = Pick<pg.ClientBase, 'query'>;

/**
 * Locks, in id order, every auction of `buyerId` that `sellerId` has joined (plus `alsoId`, if given),
 * and bumps their seq so the real-time layer republishes (ARCH section 6, SEC-041).
 * Call BEFORE touching seller_profiles or invitations: the lock order is always auction first.
 * Returns the ids to pass to onCommit after the transaction commits.
 */
export async function lockSellerAuctions(db: Db, buyerId: Id, sellerId: Id | null, alsoId?: Id): Promise<Id[]> {
  const locked = await db.query<{ id: Id }>(
    `SELECT id FROM auctions
     WHERE id = $3::uuid
        OR (buyer_id = $1::uuid AND id IN (SELECT auction_id FROM invitations WHERE seller_id = $2::uuid))
     ORDER BY id
     FOR UPDATE`,
    [buyerId, sellerId, alsoId ?? null],
  );
  const ids = locked.rows.map((r) => r.id);
  if (ids.length > 0) await db.query('UPDATE auctions SET seq = seq + 1 WHERE id = ANY($1::uuid[])', [ids]);
  return ids;
}

/** An accepted invitation (the seller registered). */
export const REGISTERED_SQL = `(i.used_at IS NOT NULL)`;
/** A link that can still be used: not accepted, not revoked (T17), not expired. */
export const UNUSED_SQL = `(i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp())`;
/** Counts an invitation as "invited" once accepted, or while its link is still usable (AR-14). */
export const INVITED_SQL = `(${REGISTERED_SQL} OR ${UNUSED_SQL})`;

export interface ProfileData { companyName: string; gstin: string; contactName: string; contactPhone: string }
export type ProfileEvent = 'profile_submitted' | 'profile_resubmitted';

/**
 * Per buyer-seller profile (PRD 3.2). New: Pending. Pending/rejected: replaced, back to Pending.
 * Approved: locked and left unchanged (returns 'locked'). Lock the seller's auctions first.
 */
export async function upsertProfile(
  db: Db,
  sellerId: Id,
  buyerId: Id,
  p: ProfileData,
  mode: 'submit' | 'resubmit_only' = 'submit',
): Promise<ProfileEvent | 'locked' | 'missing'> {
  const cur = await db.query<{ status: string }>(
    'SELECT status FROM seller_profiles WHERE seller_id = $1 AND buyer_id = $2 FOR UPDATE',
    [sellerId, buyerId],
  );
  const status = cur.rows[0]?.status;
  const values = [sellerId, buyerId, p.companyName, p.gstin, p.contactName, p.contactPhone];
  if (status === undefined) {
    if (mode === 'resubmit_only') return 'missing';
    await db.query(
      `INSERT INTO seller_profiles (seller_id, buyer_id, company_name, gstin, contact_name, contact_phone)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      values,
    );
    return 'profile_submitted';
  }
  if (status === 'approved') return 'locked';
  await db.query(
    `UPDATE seller_profiles SET company_name = $3, gstin = $4, contact_name = $5, contact_phone = $6,
       status = 'pending', reject_reason = NULL, updated_at = clock_timestamp()
     WHERE seller_id = $1 AND buyer_id = $2`,
    values,
  );
  return 'profile_resubmitted';
}
