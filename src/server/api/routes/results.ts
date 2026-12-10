// T11: override, result views and CSV export (FR-16, FR-40, FR-60). Paths are relative to /api.
//   POST /auctions/:id/override {sellerId, reason}  buyer owner; 200 BuyerResult
//   GET  /auctions/:id/result                         buyer owner -> BuyerResult, invited seller -> SellerResult
//   GET  /auctions/:id/export.csv                     buyer owner only (SEC-045)
import { Router, type Response } from 'express';
import { overrideSchema } from '../../../shared/schemas.ts';
import type { ErrorCode, OverrideDenial } from '../../../shared/types.ts';
import { requireAuctionAccess } from '../../auth/guards.ts';
import { currentUser } from '../../auth/session.ts';
import type { AppContext } from '../../context.ts';
import { loadExportRows, toCsv } from '../../engine/export.ts';
import { overrideAward } from '../../engine/override.ts';
import { buyerResult, loadResultData, sellerResult } from '../../engine/result.ts';
import { parseInput, sendError } from '../http.ts';

/** Denials that concern the chosen seller; the rest concern the auction's state. */
const TARGET_DENIALS: readonly string[] = ['same_winner', 'not_approved', 'no_bid', 'above_reserve'];
const STATE_DENIALS: readonly string[] = ['not_awarded', 'already_overridden', 'window_closed'];

/** Maps an engine error to a reply. Denial codes are returned as field codes, never free text. */
export function sendOverrideError(res: Response, error: ErrorCode | OverrideDenial): void {
  if (error === 'reason_too_short') return sendError(res, 'invalid_input', { reason: 'reason_length' });
  if (TARGET_DENIALS.includes(error)) return sendError(res, 'conflict', { sellerId: error });
  if (STATE_DENIALS.includes(error)) return sendError(res, 'conflict', { form: error });
  sendError(res, error as ErrorCode);
}

export function resultsRouter(ctx: AppContext): Router {
  const router = Router();
  const { pool } = ctx;

  // API: POST /api/auctions/:id/override
  router.post('/auctions/:id/override', requireAuctionAccess(pool, ['buyer']), async (req, res) => {
    const parsed = parseInput(overrideSchema, req.body);
    if (!parsed.ok) return void res.status(400).json(parsed.error);
    const user = currentUser(req)!;
    const auctionId = String(req.params.id);
    const outcome = await overrideAward(ctx, { userId: user.id, ip: req.ip ?? '' }, auctionId, parsed.data);
    if (!outcome.ok) return sendOverrideError(res, outcome.error);
    const data = await loadResultData(pool, auctionId);
    const body = data ? buyerResult(data) : null;
    if (!body) return sendError(res, 'internal_error');
    res.set('Cache-Control', 'no-store');
    res.json(body);
  });

  // API: GET /api/auctions/:id/result
  router.get('/auctions/:id/result', requireAuctionAccess(pool), async (req, res) => {
    const user = currentUser(req)!;
    const data = await loadResultData(pool, String(req.params.id));
    if (!data) return sendError(res, 'not_found');
    // A draft is not visible to sellers (as in the snapshot, SEC-010).
    if (user.role === 'seller' && data.auction.state === 'draft') return sendError(res, 'not_found');
    const body = user.role === 'buyer' ? buyerResult(data) : sellerResult(data, user.id);
    if (!body) return sendError(res, 'conflict', { form: 'no_result_yet' });
    res.set('Cache-Control', 'no-store');
    res.json(body);
  });

  // API: GET /api/auctions/:id/export.csv
  router.get('/auctions/:id/export.csv', requireAuctionAccess(pool, ['buyer']), async (req, res) => {
    const auctionId = String(req.params.id); // a UUID: checked by the guard
    const csv = toCsv(await loadExportRows(pool, auctionId));
    res.set('Cache-Control', 'no-store');
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="auction-${auctionId}-history.csv"`);
    res.send(String.fromCharCode(0xfeff) + csv); // BOM so spreadsheet apps read UTF-8 company names correctly
  });

  return router;
}
