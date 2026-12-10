// T08: GET /api/auctions/:id/snapshot (gap resync and reconnect, FR-13, FR-14). Paths are relative to /api.
// The seller home list is served by GET /api/auctions (T05), so it is not duplicated here.
import { Router } from 'express';
import { requireAuctionAccess } from '../../auth/guards.ts';
import { currentUser } from '../../auth/session.ts';
import type { AppContext } from '../../context.ts';
import { getSnapshot } from '../../engine/snapshot.ts';
import { sendError } from '../http.ts';

export function snapshotsRouter(ctx: AppContext): Router {
  const router = Router();

  // API: GET /api/auctions/:id/snapshot
  router.get('/auctions/:id/snapshot', requireAuctionAccess(ctx.pool), async (req, res) => {
    const user = currentUser(req)!;
    // getSnapshot re-checks access itself; a draft is not visible to sellers (404, as in SEC-010).
    const snapshot = await getSnapshot(ctx.pool, user, String(req.params.id));
    if (!snapshot) return sendError(res, 'not_found');
    res.set('Cache-Control', 'no-store');
    res.json(snapshot);
  });

  return router;
}
