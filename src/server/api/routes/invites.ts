// T05: invite links (FR-04) and invite acceptance with profile submission (FR-62). Paths are relative to /api.
import { createHash, randomBytes } from 'node:crypto';
import { Router, type Request } from 'express';
import type pg from 'pg';
import {
  acceptInviteSchema, claimInviteSchema, createInviteSchema, emptyBodySchema, idSchema, inviteTokenSchema,
} from '../../../shared/schemas.ts';
import type {
  AuctionState, Id, InviteInfo, InviteLink, InviteList, InviteListItem, InviteStatus, Me,
} from '../../../shared/types.ts';
import { writeAudit } from '../../audit.ts';
import { requireAuctionAccess } from '../../auth/guards.ts';
import { checkPasswordPolicy, hashPassword, verifyPassword } from '../../auth/password.ts';
import { currentUser, regenerateSession, saveSession } from '../../auth/session.ts';
import type { AppContext } from '../../context.ts';
import { withTransaction } from '../../db.ts';
import { CAP_MESSAGES, lockBuyer, MAX_UNUSED_INVITES } from './auctions.ts';
import { iso, parseInput, sendError } from '../http.ts';
import { lockSellerAuctions, type ProfileData, UNUSED_SQL, upsertProfile } from '../../queries.ts';

export const INVITE_TTL_HOURS = 72;
const OPEN_STATES: readonly AuctionState[] = ['draft', 'scheduled', 'live', 'waiting'];

/** 32 random bytes, base64url (43 chars). Only the SHA-256 hex digest is stored (SEC-008). */
export function newInviteToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashInviteToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** A usable invitation: unused, unexpired (DB clock) and its auction still open. */
const VALID_INVITE_SQL = `
  SELECT i.id, i.auction_id, i.expires_at, a.buyer_id, a.product, a.qty, a.unit, a.start_at,
    u.display_name AS buyer_display_name, (u.created_via = 'signup') AS buyer_self_registered
  FROM invitations i JOIN auctions a ON a.id = i.auction_id JOIN users u ON u.id = a.buyer_id
  WHERE i.token_hash = $1 AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp()
    AND a.state = ANY($2::text[])`;

/** T17: status from the DB clock (SEC-022). Registered wins; a used link cannot be revoked (DB check). */
const INVITE_LIST_SQL = `
  SELECT id, label, created_at, expires_at, used_at, revoked_at,
    CASE WHEN used_at IS NOT NULL THEN 'registered'
         WHEN revoked_at IS NOT NULL THEN 'revoked'
         WHEN expires_at <= clock_timestamp() THEN 'expired'
         ELSE 'unused' END AS status
  FROM invitations WHERE auction_id = $1 AND kind = 'link'
  ORDER BY created_at DESC, id`;

export interface InviteListRow {
  id: Id; label: string | null; status: InviteStatus;
  created_at: Date; expires_at: Date; used_at: Date | null; revoked_at: Date | null;
}

/** Explicit allow-list (SEC-030): no token hash, no seller identity. */
export function toInviteListItem(row: InviteListRow): InviteListItem {
  return {
    id: row.id, label: row.label, status: row.status, createdAt: iso(row.created_at), expiresAt: iso(row.expires_at),
    usedAt: row.used_at ? iso(row.used_at) : null, revokedAt: row.revoked_at ? iso(row.revoked_at) : null,
  };
}

type Db = Pick<pg.ClientBase, 'query'>;
type RevokeResult = 'revoked' | 'not_found' | 'conflict';

/** Revokes an unused link of this auction. Caller holds the auction row lock (lock order, SEC-041). */
async function revokeInvite(db: Db, auctionId: Id, invitationId: Id): Promise<RevokeResult> {
  const r = await db.query(
    `UPDATE invitations SET revoked_at = clock_timestamp()
     WHERE id = $1 AND auction_id = $2 AND kind = 'link' AND used_at IS NULL AND revoked_at IS NULL RETURNING id`,
    [invitationId, auctionId],
  );
  if (r.rowCount) {
    await db.query('UPDATE auctions SET seq = seq + 1 WHERE id = $1', [auctionId]); // buyer view republishes
    return 'revoked';
  }
  const exists = await db.query(
    `SELECT 1 FROM invitations WHERE id = $1 AND auction_id = $2 AND kind = 'link'`, [invitationId, auctionId],
  );
  return exists.rows.length > 0 ? 'conflict' : 'not_found';
}

interface InviteRow { id: Id; auction_id: Id; expires_at: Date; buyer_id: Id; product: string; qty: number; unit: string; start_at: Date; buyer_display_name: string | null; buyer_self_registered: boolean }

/** Thrown inside a transaction to roll it back and answer with a generic code. */
class Abort extends Error {
  readonly code: 'invalid_invite' | 'conflict';
  constructor(code: 'invalid_invite' | 'conflict') {
    super(code);
    this.code = code;
  }
}

/** New session id for a seller (SEC-005, SEC-085): regenerate first, then set the identity. */
async function startSession(req: Request, sellerId: Id, authAt: number): Promise<void> {
  await regenerateSession(req);
  req.session.userId = sellerId;
  req.session.role = 'seller';
  req.session.authAt = authAt;
  await saveSession(req);
}

/**
 * Binds a checked invite to a seller in the caller's transaction: auction locks first (SEC-041), then the
 * invitation FOR UPDATE and a re-check, then used_at, the per-buyer profile (Pending) and the audit events.
 * Throws Abort when the link was used, revoked or expired meanwhile, or the seller already joined the auction.
 */
async function consumeInvite(
  client: Db, pre: InviteRow, sellerId: Id, profile: ProfileData,
  audit: { ip: string | undefined; data: Record<string, unknown> },
): Promise<Id[]> {
  const touched = await lockSellerAuctions(client, pre.buyer_id, sellerId, pre.auction_id);
  const inv = await client.query<{ id: Id }>(
    `SELECT i.id FROM invitations i JOIN auctions a ON a.id = i.auction_id
     WHERE i.id = $1 AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp()
       AND a.state = ANY($2::text[])
     FOR UPDATE OF i`,
    [pre.id, OPEN_STATES],
  );
  if (!inv.rows[0]) throw new Abort('invalid_invite');
  const dup = await client.query('SELECT 1 FROM invitations WHERE auction_id = $1 AND seller_id = $2', [
    pre.auction_id, sellerId,
  ]);
  if (dup.rows.length > 0) throw new Abort('conflict'); // already joined this auction

  await client.query('UPDATE invitations SET seller_id = $2, used_at = clock_timestamp() WHERE id = $1', [
    pre.id, sellerId,
  ]);
  const profileEvent = await upsertProfile(client, sellerId, pre.buyer_id, profile);
  const actor = { auctionId: pre.auction_id, actorUserId: sellerId, ip: audit.ip };
  if (profileEvent !== 'locked' && profileEvent !== 'missing') {
    await writeAudit(client, { ...actor, type: profileEvent, data: { buyerId: pre.buyer_id } });
  }
  await writeAudit(client, { ...actor, type: 'invite_accepted', data: { invitationId: pre.id, ...audit.data } });
  return touched;
}

export function invitesRouter(ctx: AppContext): Router {
  const router = Router();
  const { pool } = ctx;

  // Buyer creates a single-use link; the raw token is returned only in this response.
  // With `replaces`, that unused link is revoked in the same transaction and its label carried over (T17).
  // API: POST /api/auctions/:id/invites
  router.post('/auctions/:id/invites', requireAuctionAccess(pool, ['buyer']), async (req, res) => {
    const parsed = parseInput(createInviteSchema, req.body);
    if (!parsed.ok) return void res.status(400).json(parsed.error);
    const user = currentUser(req)!;
    const auctionId = String(req.params.id);
    const { replaces } = parsed.data;
    const token = newInviteToken();
    const created = await withTransaction(pool, async (client) => {
      const a = await client.query<{ state: AuctionState }>('SELECT state FROM auctions WHERE id = $1 FOR UPDATE', [
        auctionId,
      ]);
      if (!OPEN_STATES.includes(a.rows[0]?.state as AuctionState)) return 'conflict' as const;
      let label = parsed.data.label ?? null;
      if (replaces) {
        const old = await client.query<{ label: string | null }>(
          'SELECT label FROM invitations WHERE id = $1 AND auction_id = $2',
          [replaces, auctionId],
        );
        label ??= old.rows[0]?.label ?? null;
        const revoked = await revokeInvite(client, auctionId, replaces);
        if (revoked !== 'revoked') return revoked;
      }
      await lockBuyer(client, user.id); // after the auction lock; serialises the cap check (SEC-089)
      const unused = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM invitations i JOIN auctions a ON a.id = i.auction_id
         WHERE a.buyer_id = $1 AND ${UNUSED_SQL}`,
        [user.id],
      );
      if ((unused.rows[0]?.n ?? 0) >= MAX_UNUSED_INVITES) return 'cap' as const; // a replaced link is already revoked
      const r = await client.query<{ id: Id; expires_at: Date }>(
        `INSERT INTO invitations (auction_id, token_hash, expires_at, label)
         VALUES ($1, $2, clock_timestamp() + make_interval(hours => $3::int), $4)
         RETURNING id, expires_at`,
        [auctionId, hashInviteToken(token), INVITE_TTL_HOURS, label],
      );
      const row = r.rows[0]!;
      const actor = { auctionId, actorUserId: user.id, ip: req.ip };
      if (replaces) {
        await writeAudit(client, {
          ...actor, type: 'invite_revoked', data: { invitationId: replaces, reason: 'replaced', replacedBy: row.id },
        });
      }
      await writeAudit(client, {
        ...actor, type: 'invite_created', data: replaces ? { invitationId: row.id, replaces } : { invitationId: row.id },
      });
      return { ...row, label };
    });
    if (created === 'cap') return sendError(res, 'invite_cap', undefined, CAP_MESSAGES.invite_cap);
    if (typeof created === 'string') return sendError(res, created);
    if (replaces) ctx.onCommit(auctionId);
    const body: InviteLink = {
      id: created.id, label: created.label, url: `${ctx.config.appOrigin}/invite/${token}`,
      expiresAt: iso(created.expires_at),
    };
    res.status(201).json(body);
  });

  // T17: the buyer's own invite list with status and label. Links cannot be shown again (hash only).
  // API: GET /api/auctions/:id/invites
  router.get('/auctions/:id/invites', requireAuctionAccess(pool, ['buyer']), async (req, res) => {
    const r = await pool.query<InviteListRow>(INVITE_LIST_SQL, [String(req.params.id)]);
    res.json({ invites: r.rows.map(toInviteListItem) } satisfies InviteList);
  });

  // T17: revoke an unused link. A revoked link then gets the same answer as an expired one (SEC-008).
  // API: POST /api/auctions/:id/invites/:inviteId/revoke
  router.post('/auctions/:id/invites/:inviteId/revoke', requireAuctionAccess(pool, ['buyer']), async (req, res) => {
    const parsed = parseInput(emptyBodySchema, req.body);
    if (!parsed.ok) return void res.status(400).json(parsed.error);
    const invitationId = idSchema.safeParse(req.params.inviteId);
    if (!invitationId.success) return sendError(res, 'not_found');
    const user = currentUser(req)!;
    const auctionId = String(req.params.id);
    const result = await withTransaction(pool, async (client) => {
      await client.query('SELECT 1 FROM auctions WHERE id = $1 FOR UPDATE', [auctionId]); // lock order (SEC-041)
      const outcome = await revokeInvite(client, auctionId, invitationId.data);
      if (outcome === 'revoked') {
        await writeAudit(client, {
          type: 'invite_revoked', auctionId, actorUserId: user.id, ip: req.ip,
          data: { invitationId: invitationId.data, reason: 'revoked' },
        });
      }
      return outcome;
    });
    if (result !== 'revoked') return sendError(res, result);
    ctx.onCommit(auctionId);
    res.status(204).end();
  });

  // Public: validate a link. Unknown, used, expired, revoked or closed all give the same answer (SEC-008).
  // API: GET /api/invites/:token
  router.get('/invites/:token', async (req, res) => {
    const token = inviteTokenSchema.safeParse(req.params.token);
    if (!token.success) return sendError(res, 'invalid_invite');
    const r = await pool.query<InviteRow>(VALID_INVITE_SQL, [hashInviteToken(token.data), OPEN_STATES]);
    const row = r.rows[0];
    if (!row) return sendError(res, 'invalid_invite');
    // Allow-list (SEC-030): this endpoint is unauthenticated. Never add ceiling, reserve, step, sellers or emails.
    // buyerName is the operator-set business name, or a fixed fallback: never the buyer's email (CR-3).
    const body: InviteInfo = {
      buyerName: row.buyer_display_name ?? 'A buyer', product: row.product, qty: row.qty, unit: row.unit, startAt: iso(row.start_at), expiresAt: iso(row.expires_at),
      buyerSelfRegistered: row.buyer_self_registered, // boolean only, never the buyer's identity (SEC-088)
    };
    res.json(body);
  });

  // Accept: new seller sets a password, existing seller proves theirs (SEC-009, SEC-086a). Starts a session.
  // Failed attempts count against the shared login limits, so this is not a password-guessing side door.
  // API: POST /api/invites/:token/accept
  router.post('/invites/:token/accept', ...ctx.limits.login, async (req, res) => {
    const token = inviteTokenSchema.safeParse(req.params.token);
    if (!token.success) return sendError(res, 'invalid_invite');
    const parsed = parseInput(acceptInviteSchema, req.body);
    if (!parsed.ok) return void res.status(400).json(parsed.error);
    const { email, password, profile } = parsed.data;

    // Cheap check first, so the endpoint never verifies passwords for a dead link.
    const pre = (await pool.query<InviteRow>(VALID_INVITE_SQL, [hashInviteToken(token.data), OPEN_STATES])).rows[0];
    if (!pre) return sendError(res, 'invalid_invite');

    const found = await pool.query<{ id: Id; role: string; password_hash: string }>(
      'SELECT id, role, password_hash FROM users WHERE email = $1',
      [email],
    );
    const existing = found.rows[0];
    let newHash: string | null = null;
    if (existing) {
      if (!(await verifyPassword(existing.password_hash, password))) {
        await writeAudit(pool, { type: 'login_failed', data: { userId: existing.id, via: 'invite' }, ip: req.ip });
        return sendError(res, 'invalid_credentials');
      }
      // Only after the correct password (SEC-086c): no session change, token stays valid.
      if (existing.role !== 'seller') return sendError(res, 'buyer_cannot_accept');
    } else {
      const problem = checkPasswordPolicy(password, email);
      if (problem) return sendError(res, 'invalid_input', { password: problem });
      // New accounts count toward the per-IP sign-up limits, not the global ceiling (SEC-082).
      if (!ctx.limits.signup.take(req.ip ?? '', { global: false })) return sendError(res, 'rate_limited');
      newHash = await hashPassword(password);
    }

    let accepted: { sellerId: Id; touched: Id[] };
    try {
      accepted = await withTransaction(pool, async (client) => {
        let sellerId = existing?.id;
        if (!sellerId) {
          const ins = await client.query<{ id: Id }>(
            `INSERT INTO users (email, password_hash, role, created_via) VALUES ($1, $2, 'seller', 'invite')
             ON CONFLICT (email) DO NOTHING RETURNING id`,
            [email, newHash],
          );
          sellerId = ins.rows[0]?.id;
          if (!sellerId) throw new Abort('conflict'); // account created concurrently: retry signs in
        }
        const touched = await consumeInvite(client, pre, sellerId, profile, {
          ip: req.ip, data: { newAccount: !existing },
        });
        return { sellerId, touched };
      });
    } catch (err) {
      if (err instanceof Abort) return sendError(res, err.code);
      throw err;
    }
    for (const id of accepted.touched) ctx.onCommit(id);

    await startSession(req, accepted.sellerId, Date.now()); // fresh session id (SEC-005, SEC-085)
    res.json({ id: accepted.sellerId, email, role: 'seller' } satisfies Me);
  });

  // Claim (SEC-086b): a signed-in seller uses a link. The token is consumed only here, after a successful login.
  // No password is verified, so the login limiter is not involved (SEC-087).
  // API: POST /api/invites/:token/claim
  router.post('/invites/:token/claim', async (req, res) => {
    const user = currentUser(req);
    if (!user) return sendError(res, 'unauthenticated');
    if (user.role !== 'seller') return sendError(res, 'buyer_cannot_accept'); // token untouched
    const token = inviteTokenSchema.safeParse(req.params.token);
    if (!token.success) return sendError(res, 'invalid_invite');
    const parsed = parseInput(claimInviteSchema, req.body);
    if (!parsed.ok) return void res.status(400).json(parsed.error);

    const pre = (await pool.query<InviteRow>(VALID_INVITE_SQL, [hashInviteToken(token.data), OPEN_STATES])).rows[0];
    if (!pre) return sendError(res, 'invalid_invite');

    let claimed: { email: string; touched: Id[] };
    try {
      claimed = await withTransaction(pool, async (client) => {
        const touched = await consumeInvite(client, pre, user.id, parsed.data.profile, {
          ip: req.ip, data: { via: 'claim' },
        });
        const u = await client.query<{ email: string }>('SELECT email FROM users WHERE id = $1', [user.id]);
        return { email: u.rows[0]!.email, touched };
      });
    } catch (err) {
      if (err instanceof Abort) return sendError(res, err.code);
      throw err;
    }
    for (const id of claimed.touched) ctx.onCommit(id);

    // Same identity, new session id (SEC-085). Keeps the login time, so the absolute timeout is not extended.
    await startSession(req, user.id, req.session.authAt ?? Date.now());
    res.json({ id: user.id, email: claimed.email, role: 'seller' } satisfies Me);
  });

  return router;
}
