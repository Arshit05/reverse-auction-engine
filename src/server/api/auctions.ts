// T05: auction list, create, edit draft, publish, accept rules + T&C. Paths are relative to /api.
import { Router, type Request } from 'express';
import type pg from 'pg';
import { sellerVisibleState } from '../../shared/rules.ts';
import { acceptRulesSchema, auctionInputSchema, emptyBodySchema, startTimeSchema, type AuctionData } from '../../shared/schemas.ts';
import type {
  ApprovalStatus, AuctionState, AuctionTerms, BuyerAuctionItem, Id, SellerHomeItem,
} from '../../shared/types.ts';
import { writeAudit } from '../audit.ts';
import { requireAuctionAccess, requireAuth, requireRole } from '../auth/guards.ts';
import { currentUser } from '../auth/session.ts';
import type { AppContext } from '../context.ts';
import { withTransaction } from '../db.ts';
import { CURRENT_TC_VERSION, termsDocument, termsHash } from '../terms.ts';
import { iso, parseInput, sendError } from './http.ts';
import { INVITED_SQL, REGISTERED_SQL, UNUSED_SQL } from './setup-db.ts';

export const MIN_INVITED_TO_PUBLISH = 3; // AR-14
export const MAX_UNUSED_INVITES = 50; // SEC-089
export const MAX_DRAFT_AUCTIONS = 10; // SEC-089
export const CAP_MESSAGES = {
  invite_cap: `You have ${MAX_UNUSED_INVITES} unused invite links. Revoke some or wait for them to be used or to expire, then try again.`,
  draft_cap: `You have ${MAX_DRAFT_AUCTIONS} draft auctions. Publish or cancel one before creating another.`,
} as const;

/** Serialises cap checks per buyer. NO KEY UPDATE: conflicts with itself but not with FK inserts. Locks last (after any auction lock). */
export async function lockBuyer(db: Pick<pg.ClientBase, 'query'>, buyerId: Id): Promise<void> {
  await db.query('SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE', [buyerId]);
}
const RULES_OPEN_STATES: readonly AuctionState[] = ['draft', 'scheduled', 'live'];

interface TermsRow {
  id: Id; product: string; qty: number; unit: string; delivery_terms: string;
  state: AuctionState; start_at: Date; end_at: Date;
}
const TERMS_COLUMNS = 'a.id, a.product, a.qty, a.unit, a.delivery_terms, a.state, a.start_at, a.end_at';

/** Explicit allow-list: never spread DB rows into responses (SEC-030). */
export function auctionTerms(row: TermsRow): AuctionTerms {
  return {
    id: row.id, product: row.product, qty: row.qty, unit: row.unit, deliveryTerms: row.delivery_terms,
    state: row.state, startAt: iso(row.start_at), endAt: iso(row.end_at),
  };
}

/** FR-61 seller home item: terms, own approval status and the buyer id (for resubmission) only. */
export function sellerHome(row: TermsRow & { approval_status: ApprovalStatus | null; buyer_id: Id }): SellerHomeItem {
  return { ...auctionTerms(row), state: sellerVisibleState(row.state), approvalStatus: row.approval_status ?? 'pending', buyerId: row.buyer_id };
}

const auctionValues = (a: AuctionData) => [
  a.product, a.qty, a.unit, a.deliveryTerms, a.ceiling, a.reserve, a.step, a.startAt, a.durationMin,
];

async function startIsFuture(db: Pick<pg.ClientBase, 'query'>, startAt: string): Promise<boolean> {
  const r = await db.query<{ future: boolean }>('SELECT $1::timestamptz > clock_timestamp() AS future', [startAt]);
  return r.rows[0]?.future === true; // DB clock decides (SEC-022)
}

const auctionId = (req: Request) => String(req.params.id);

export function auctionsRouter(ctx: AppContext): Router {
  const router = Router();
  const { pool } = ctx;

  router.get('/auctions', requireAuth, async (req, res) => {
    const user = currentUser(req)!;
    if (user.role === 'buyer') {
      const r = await pool.query<TermsRow & { registered_count: number; unused_count: number; approved_count: number; pending_count: number }>(
        `SELECT ${TERMS_COLUMNS},
           (SELECT count(*)::int FROM invitations i WHERE i.auction_id = a.id AND ${REGISTERED_SQL}) AS registered_count,
           (SELECT count(*)::int FROM invitations i WHERE i.auction_id = a.id AND ${UNUSED_SQL}) AS unused_count,
           (SELECT count(*)::int FROM invitations i
              JOIN seller_profiles p ON p.seller_id = i.seller_id AND p.buyer_id = a.buyer_id
             WHERE i.auction_id = a.id AND p.status = 'approved') AS approved_count,
           (SELECT count(*)::int FROM invitations i
              JOIN seller_profiles p ON p.seller_id = i.seller_id AND p.buyer_id = a.buyer_id
             WHERE i.auction_id = a.id AND p.status = 'pending') AS pending_count
         FROM auctions a WHERE a.buyer_id = $1 ORDER BY a.created_at DESC`,
        [user.id],
      );
      const auctions: BuyerAuctionItem[] = r.rows.map((row) => ({
        ...auctionTerms(row),
        invitedCount: row.registered_count + row.unused_count, // same rule as publish (INVITED_SQL)
        registeredCount: row.registered_count,
        unusedCount: row.unused_count,
        approvedCount: row.approved_count,
        pendingCount: row.pending_count, // buyer-only; never in seller types or payloads
      }));
      return void res.json({ view: 'buyer', auctions });
    }
    // Seller: only published auctions they joined by invite (FR-19, FR-61).
    const r = await pool.query<TermsRow & { approval_status: ApprovalStatus | null; buyer_id: Id }>(
      `SELECT ${TERMS_COLUMNS}, a.buyer_id, p.status AS approval_status
       FROM invitations i
       JOIN auctions a ON a.id = i.auction_id
       LEFT JOIN seller_profiles p ON p.seller_id = i.seller_id AND p.buyer_id = a.buyer_id
       WHERE i.seller_id = $1 AND i.used_at IS NOT NULL AND a.state <> 'draft'
       ORDER BY a.start_at DESC`,
      [user.id],
    );
    res.json({ view: 'seller', auctions: r.rows.map(sellerHome) });
  });

  router.post('/auctions', requireRole('buyer'), async (req, res) => {
    const parsed = parseInput(auctionInputSchema, req.body);
    if (!parsed.ok) return void res.status(400).json(parsed.error);
    const user = currentUser(req)!;
    const id = await withTransaction(pool, async (client) => {
      if (!(await startIsFuture(client, parsed.data.startAt))) return 'past' as const;
      await lockBuyer(client, user.id);
      const drafts = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM auctions WHERE buyer_id = $1 AND state = 'draft'`, [user.id],
      );
      if ((drafts.rows[0]?.n ?? 0) >= MAX_DRAFT_AUCTIONS) return 'cap' as const;
      const r = await client.query<{ id: Id }>(
        `INSERT INTO auctions (buyer_id, product, qty, unit, delivery_terms, ceiling_paise, reserve_paise,
           step_paise, start_at, duration_min, end_at, tc_version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $9::timestamptz + make_interval(mins => $10::int), $11)
         RETURNING id`,
        [user.id, ...auctionValues(parsed.data), CURRENT_TC_VERSION],
      );
      return r.rows[0]!.id;
    });
    if (id === 'past') return sendError(res, 'invalid_input', { startAt: 'start_in_past' });
    if (id === 'cap') return sendError(res, 'draft_cap', undefined, CAP_MESSAGES.draft_cap);
    res.status(201).json({ id });
  });

  // Draft only; replaces all terms (AR-12: terms never change once published).
  router.patch('/auctions/:id', requireAuctionAccess(pool, ['buyer']), async (req, res) => {
    const startOnly = parseInput(startTimeSchema, req.body);
    const parsed = startOnly.ok ? null : parseInput(auctionInputSchema, req.body);
    if (parsed && !parsed.ok) return void res.status(400).json(parsed.error);
    const outcome = await withTransaction(pool, async (client) => {
      const r = await client.query<{ state: AuctionState }>('SELECT state FROM auctions WHERE id = $1 FOR UPDATE', [
        auctionId(req),
      ]);
      if (r.rows[0]?.state !== 'draft') return 'conflict' as const;
      if (startOnly.ok) {
        if (!(await startIsFuture(client, startOnly.data.startAt))) return 'past' as const;
        await client.query(
          `UPDATE auctions SET start_at = $2, end_at = $2::timestamptz + make_interval(mins => duration_min)
           WHERE id = $1`,
          [auctionId(req), startOnly.data.startAt],
        );
        return 'ok' as const;
      }
      if (!parsed?.ok) return 'conflict' as const;
      if (!(await startIsFuture(client, parsed.data.startAt))) return 'past' as const;
      await client.query(
        `UPDATE auctions SET product = $2, qty = $3, unit = $4, delivery_terms = $5, ceiling_paise = $6,
           reserve_paise = $7, step_paise = $8, start_at = $9, duration_min = $10,
           end_at = $9::timestamptz + make_interval(mins => $10::int)
         WHERE id = $1`,
        [auctionId(req), ...auctionValues(parsed.data)],
      );
      return 'ok' as const;
    });
    if (outcome === 'conflict') return sendError(res, 'conflict');
    if (outcome === 'past') return sendError(res, 'invalid_input', { startAt: 'start_in_past' });
    res.status(204).end();
  });

  router.post('/auctions/:id/publish', requireAuctionAccess(pool, ['buyer']), async (req, res) => {
    const parsed = parseInput(emptyBodySchema, req.body);
    if (!parsed.ok) return void res.status(400).json(parsed.error);
    const user = currentUser(req)!;
    const id = auctionId(req);
    type Outcome = { error: null } | { error: 'conflict' | 'invalid_input'; fields?: Record<string, string> };
    const outcome = await withTransaction(pool, async (client): Promise<Outcome> => {
      const r = await client.query<{ state: AuctionState; future: boolean }>(
        'SELECT state, start_at > clock_timestamp() AS future FROM auctions WHERE id = $1 FOR UPDATE',
        [id],
      );
      const row = r.rows[0];
      if (row?.state !== 'draft') return { error: 'conflict' };
      if (!row.future) return { error: 'invalid_input', fields: { startAt: 'start_in_past' } };
      const c = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM invitations i WHERE i.auction_id = $1 AND ${INVITED_SQL}`,
        [id],
      );
      const invited = c.rows[0]?.n ?? 0;
      if (invited < MIN_INVITED_TO_PUBLISH) {
        return { error: 'conflict', fields: { invites: 'too_few_invites' } };
      }
      await client.query(`UPDATE auctions SET state = 'scheduled', seq = seq + 1 WHERE id = $1`, [id]);
      await writeAudit(client, {
        type: 'auction_published', auctionId: id, actorUserId: user.id, data: { invited }, ip: req.ip,
      });
      return { error: null };
    });
    if (outcome.error) return sendError(res, outcome.error, outcome.fields);
    ctx.onCommit(id);
    res.status(204).end();
  });

  // FR-30: the text of this auction's terms version, for the invited seller.
  router.get('/auctions/:id/terms', requireAuctionAccess(pool, ['seller']), async (req, res) => {
    const r = await pool.query<{ tc_version: string }>('SELECT tc_version FROM auctions WHERE id = $1', [
      auctionId(req),
    ]);
    const doc = r.rows[0] && termsDocument(r.rows[0].tc_version);
    if (!doc) return sendError(res, 'not_found');
    res.json(doc);
  });

  // FR-25 / FR-30: rules + PLACEHOLDER T&C acceptance before the first bid; approval not required.
  router.post('/auctions/:id/accept-rules', requireAuctionAccess(pool, ['seller']), async (req, res) => {
    const parsed = parseInput(acceptRulesSchema, req.body);
    if (!parsed.ok) return void res.status(400).json(parsed.error);
    const user = currentUser(req)!;
    const id = auctionId(req);
    const outcome = await withTransaction(pool, async (client) => {
      const a = await client.query<{ state: AuctionState; tc_version: string }>(
        'SELECT state, tc_version FROM auctions WHERE id = $1 FOR UPDATE',
        [id],
      );
      const auction = a.rows[0];
      if (!auction || !RULES_OPEN_STATES.includes(auction.state)) return 'conflict' as const;
      const doc = termsDocument(auction.tc_version);
      // No acceptance of a version whose text the server cannot show.
      if (!doc || auction.tc_version !== parsed.data.tcVersion) return 'version' as const;
      // Re-checked under the lock (SEC-041); the invitation is this seller's own.
      const updated = await client.query<{ id: Id; accepted_at: Date }>(
        `UPDATE invitations SET rules_accepted_at = clock_timestamp(), tc_version_accepted = $3
         WHERE auction_id = $1 AND seller_id = $2 AND used_at IS NOT NULL AND rules_accepted_at IS NULL
         RETURNING id, rules_accepted_at AS accepted_at`,
        [id, user.id, auction.tc_version],
      );
      const row = updated.rows[0];
      if (!row) return 'already' as const;
      await client.query('UPDATE auctions SET seq = seq + 1 WHERE id = $1', [id]);
      await writeAudit(client, {
        type: 'rules_accepted', auctionId: id, actorUserId: user.id, ip: req.ip,
        data: {
          invitationId: row.id, tcVersion: auction.tc_version, tcSha256: termsHash(doc),
          acceptedAt: iso(row.accepted_at),
        },
      });
      return 'ok' as const;
    });
    if (outcome === 'conflict') return sendError(res, 'conflict');
    if (outcome === 'version') return sendError(res, 'conflict', { tcVersion: 'tc_version_mismatch' });
    if (outcome === 'ok') ctx.onCommit(id);
    res.status(204).end(); // repeat acceptance is a no-op: the first record stands
  });

  return router;
}
