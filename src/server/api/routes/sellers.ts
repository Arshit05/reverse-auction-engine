// T05: supplier verification (PRD 3.2, FR-62): seller resubmit, buyer approve/reject. Paths are relative to /api.
import { Router, type Request, type Response } from 'express';
import type pg from 'pg';
import { emptyBodySchema, idSchema, profileSchema, rejectSellerSchema } from '../../../shared/schemas.ts';
import type { Id, LatestProfile } from '../../../shared/types.ts';
import { writeAudit } from '../../audit.ts';
import { requireAuctionAccess, requireRole } from '../../auth/guards.ts';
import { currentUser } from '../../auth/session.ts';
import type { AppContext } from '../../context.ts';
import { withTransaction } from '../../db.ts';
import { parseInput, sendError } from '../http.ts';
import { lockSellerAuctions, upsertProfile } from '../../queries.ts';

type Decision = { kind: 'approve' } | { kind: 'reject'; reason: string };

export function sellersRouter(ctx: AppContext): Router {
  const router = Router();
  const { pool } = ctx;

  // T24 (SEC-086d): the caller's own most recent details, to pre-fill a new invite or join request.
  // Rev 9 (ARCH 16.6): the newer of the latest pair profile and the latest join request. Own data only.
  // API: GET /api/profile/latest
  router.get('/profile/latest', requireRole('seller'), async (req, res) => {
    const user = currentUser(req)!;
    const r = await pool.query<{ company_name: string; gstin: string; contact_name: string; contact_phone: string }>(
      `SELECT company_name, gstin, contact_name, contact_phone FROM (
         (SELECT company_name, gstin, contact_name, contact_phone, updated_at AS at FROM seller_profiles
           WHERE seller_id = $1 ORDER BY updated_at DESC LIMIT 1)
         UNION ALL
         (SELECT company_name, gstin, contact_name, contact_phone, created_at AS at FROM join_requests
           WHERE seller_id = $1 ORDER BY created_at DESC LIMIT 1)
       ) latest ORDER BY at DESC LIMIT 1`,
      [user.id],
    );
    const row = r.rows[0];
    const body: LatestProfile = {
      profile: row
        ? { companyName: row.company_name, gstin: row.gstin, contactName: row.contact_name, contactPhone: row.contact_phone }
        : null,
    };
    res.json(body);
  });

  // Seller corrects details for one buyer; back to Pending. Approved details are locked.
  // API: PUT /api/profile/:buyerId
  router.put('/profile/:buyerId', requireRole('seller'), async (req, res) => {
    const buyerId = idSchema.safeParse(req.params.buyerId);
    if (!buyerId.success) return sendError(res, 'not_found');
    const parsed = parseInput(profileSchema, req.body);
    if (!parsed.ok) return void res.status(400).json(parsed.error);
    const user = currentUser(req)!;
    const result = await withTransaction(pool, async (client) => {
      const touched = await lockSellerAuctions(client, buyerId.data, user.id);
      const outcome = await upsertProfile(client, user.id, buyerId.data, parsed.data, 'resubmit_only');
      if (outcome === 'profile_resubmitted') {
        await writeAudit(client, {
          type: outcome, actorUserId: user.id, data: { buyerId: buyerId.data }, ip: req.ip,
        });
      }
      return { outcome, touched };
    });
    if (result.outcome === 'missing') return sendError(res, 'not_found');
    if (result.outcome === 'locked') return sendError(res, 'conflict');
    for (const id of result.touched) ctx.onCommit(id);
    res.status(204).end();
  });

  const decide = (kind: Decision['kind']) =>
    async (req: Request, res: Response) => {
      const sellerId = idSchema.safeParse(req.params.sid);
      if (!sellerId.success) return sendError(res, 'not_found');
      const parsed = kind === 'approve'
        ? parseInput(emptyBodySchema, req.body)
        : parseInput(rejectSellerSchema, req.body);
      if (!parsed.ok) return void res.status(400).json(parsed.error);
      const decision: Decision = 'reason' in parsed.data
        ? { kind: 'reject', reason: parsed.data.reason }
        : { kind: 'approve' };
      const buyer = currentUser(req)!;
      const auctionId = String(req.params.id);

      const result = await withTransaction(pool, async (client) => {
        // Auction locks first (approve-while-live, SEC-041), then the profile.
        const touched = await lockSellerAuctions(client, buyer.id, sellerId.data, auctionId);
        // Only this buyer's own invitees (SEC-012): an accepted invitation to this auction. A request
        // invitation never reaches the pair decision (SEC-099): it is per auction only.
        const invited = await client.query(
          `SELECT 1 FROM invitations WHERE auction_id = $1 AND seller_id = $2 AND used_at IS NOT NULL
             AND kind <> 'request'`,
          [auctionId, sellerId.data],
        );
        const p = await client.query<{ status: string }>(
          'SELECT status FROM seller_profiles WHERE seller_id = $1 AND buyer_id = $2 FOR UPDATE',
          [sellerId.data, buyer.id],
        );
        const status = p.rows[0]?.status;
        if (invited.rows.length === 0 || status === undefined) return { error: 'not_found' as const };
        if (status === 'approved') return { error: 'conflict' as const }; // final, no revoke
        await applyDecision(client, sellerId.data, buyer.id, decision);
        await writeAudit(client, {
          type: decision.kind === 'approve' ? 'seller_approved' : 'seller_rejected',
          auctionId, actorUserId: buyer.id, ip: req.ip,
          data: decision.kind === 'approve'
            ? { sellerId: sellerId.data, previous: status }
            : { sellerId: sellerId.data, previous: status, reason: decision.reason },
        });
        return { error: null, touched };
      });
      if (result.error) return sendError(res, result.error);
      for (const id of result.touched) ctx.onCommit(id);
      res.status(204).end();
    };

  const owner = requireAuctionAccess(pool, ['buyer']);
  // API: POST /api/auctions/:id/sellers/:sid/approve
  router.post('/auctions/:id/sellers/:sid/approve', owner, decide('approve'));
  // API: POST /api/auctions/:id/sellers/:sid/reject
  router.post('/auctions/:id/sellers/:sid/reject', owner, decide('reject'));
  return router;
}

async function applyDecision(
  client: Pick<pg.ClientBase, 'query'>, sellerId: Id, buyerId: Id, decision: Decision,
): Promise<void> {
  await client.query(
    `UPDATE seller_profiles SET status = $3, reject_reason = $4, updated_at = clock_timestamp()
     WHERE seller_id = $1 AND buyer_id = $2`,
    [sellerId, buyerId, decision.kind === 'approve' ? 'approved' : 'rejected',
      decision.kind === 'reject' ? decision.reason : null],
  );
}
