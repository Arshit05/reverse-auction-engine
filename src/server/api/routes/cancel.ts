// T07: POST /auctions/:id/cancel {reason} (paths relative to /api). Buyer owner only (FR-17).
import { Router } from 'express';
import { cancelSchema } from '../../../shared/schemas.ts';
import type { ApiError, ErrorCode } from '../../../shared/types.ts';
import { requireAuctionAccess } from '../../auth/guards.ts';
import { currentUser } from '../../auth/session.ts';
import type { AppContext } from '../../context.ts';
import { cancelAuction } from '../../engine/cancel.ts';

export function statusFor(error: ErrorCode): number {
  switch (error) {
    case 'invalid_input': return 400;
    case 'forbidden': return 403;
    case 'not_found': return 404;
    case 'conflict': return 409;
    default: return 500;
  }
}

const reasonError: ApiError = { error: 'invalid_input', fields: { reason: 'reason_length' } };

export function cancelRouter(ctx: AppContext): Router {
  const router = Router();

  // API: POST /api/auctions/:id/cancel
  router.post('/auctions/:id/cancel', requireAuctionAccess(ctx.pool, ['buyer']), async (req, res) => {
    const parsed = cancelSchema.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json(reasonError);
    const user = currentUser(req);
    if (!user) return void res.status(401).json({ error: 'unauthenticated' } satisfies ApiError);

    const actor = { userId: user.id, ip: req.ip ?? '' };
    const result = await cancelAuction(ctx, actor, req.params.id as string, parsed.data.reason);
    if (result.ok) return void res.json({ state: 'cancelled' });
    const body = result.error === 'invalid_input' ? reasonError : ({ error: result.error } satisfies ApiError);
    res.status(statusFor(result.error)).json(body);
  });

  return router;
}
