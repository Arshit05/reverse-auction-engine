// T08 acceptance against Postgres: socket auth, rooms, place_bid, snapshots, leak test (SEC-033).
// Needs TEST_DATABASE_URL (skipped without it); uses a throwaway schema and a real HTTP server.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dropSchema, provisionSchema } from '../helpers/schema.ts';
import { seedBuyer } from '../../scripts/seed-buyer.ts';
import { createApp } from '../../src/server/app.ts';
import { hashPassword } from '../../src/server/auth/password.ts';
import type { Config } from '../../src/server/config.ts';
import { createContext, type AppContext } from '../../src/server/context.ts';
import { closeIfDue, startIfDue } from '../../src/server/engine/close.ts';
import { createLogger } from '../../src/server/logger.ts';
import { attachRealtime, type RealtimeServer } from '../../src/server/realtime/index.ts';
import { CURRENT_TC_VERSION } from '../../src/server/terms.ts';
import type {
  AuctionUpdate, BidOutcome, ClientToServerEvents, Id, JoinAck, ServerToClientEvents,
} from '../../src/shared/types.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const url = process.env.TEST_DATABASE_URL;
const ORIGIN = 'http://localhost:5173';
const RESERVE_PAISE = 987_654; // distinctive value for the leak scan
type Client = Socket<ServerToClientEvents, ClientToServerEvents>;

interface Seller {
  id: Id;
  email: string;
  company: string;
  gstin: string;
  contactName: string;
  phone: string;
  cookie: string;
}

describe.skipIf(!url)('real-time layer and snapshots (T08)', () => {
  const schema = `t08_${randomBytes(6).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');
  const sockets: Client[] = [];
  const servers: { http: HttpServer; io: RealtimeServer }[] = [];
  let pool: pg.Pool;
  let ctx: AppContext;
  let base: string;
  let buyerId: Id;
  let buyerCookie: string;
  let otherBuyerCookie: string;
  const sellers: Seller[] = [];

  async function startServer(context: AppContext, placeBid?: Parameters<typeof attachRealtime>[2]) {
    const http = createServer(createApp(context));
    const io = attachRealtime(http, context, placeBid);
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    servers.push({ http, io });
    return `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  }

  async function login(email: string, at = base): Promise<string> {
    const res = await fetch(`${at}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ email, password }),
    });
    expect(res.status).toBe(200);
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith('sid='));
    return cookie!.split(';')[0]!;
  }

  const http = (method: string, path: string, cookie: string, body?: unknown) =>
    fetch(`${base}/api${path}`, {
      method,
      headers: { Cookie: cookie, Origin: ORIGIN, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  function open(
    cookie: string | null, origin = ORIGIN, at = base, transport: 'websocket' | 'polling' = 'websocket',
  ): Promise<Client> {
    const socket: Client = connect(at, {
      transports: [transport], reconnection: false, forceNew: true,
      extraHeaders: { Origin: origin, ...(cookie ? { Cookie: cookie } : {}) },
    });
    sockets.push(socket);
    return new Promise((resolve, reject) => {
      socket.once('connect', () => resolve(socket));
      socket.once('connect_error', (err) => reject(err));
    });
  }

  const join = (s: Client, auctionId: unknown) =>
    s.timeout(5000).emitWithAck('join_auction', { auctionId } as { auctionId: string }) as Promise<JoinAck>;
  const bid = (s: Client, payload: Record<string, unknown>) =>
    s.timeout(5000).emitWithAck('place_bid', payload as never) as Promise<BidOutcome>;
  const bidOf = (auctionId: Id, amount: string, extra: Record<string, unknown> = {}) =>
    ({ auctionId, amount, requestId: randomUUID(), confirmedUnusual: false, ...extra });

  async function waitFor(check: () => boolean, ms = 5000) {
    const until = Date.now() + ms;
    while (!check()) {
      if (Date.now() > until) throw new Error('timed out waiting');
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  async function addSeller(n: number): Promise<Seller> {
    const email = `t08.seller${n}.${randomBytes(3).toString('hex')}@example.com`;
    const r = await pool.query<{ id: Id }>(
      `INSERT INTO users (email, password_hash, role) VALUES ($1, $2, 'seller') RETURNING id`,
      [email, await hashPassword(password)],
    );
    const seller = {
      id: r.rows[0]!.id, email, company: `Leaky Traders ${n} Pvt Ltd`, gstin: `27ABCDE${1000 + n}F1Z5`,
      contactName: `Contact Person ${n}`, phone: `+9198765${10000 + n}`, cookie: '',
    };
    seller.cookie = await login(email);
    return seller;
  }

  async function profile(s: Seller, status: 'pending' | 'approved' | 'rejected') {
    await pool.query(
      `INSERT INTO seller_profiles (seller_id, buyer_id, company_name, gstin, contact_name, contact_phone, status, reject_reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [s.id, buyerId, s.company, s.gstin, s.contactName, s.phone, status,
        status === 'rejected' ? 'GSTIN format does not match' : null],
    );
  }

  /** Auction owned by buyer A; times are seconds from the DB clock. */
  async function addAuction(state = 'scheduled', startIn = -1, endIn = 600): Promise<Id> {
    const r = await pool.query<{ id: Id }>(
      `INSERT INTO auctions (buyer_id, product, qty, unit, delivery_terms, ceiling_paise, reserve_paise, step_paise,
         start_at, duration_min, end_at, state, tc_version)
       VALUES ($1, 'Copper wire', 10, 'kg', 'Delivered Pune', 1000000, $2, 1000,
         clock_timestamp() + $3 * interval '1 second', 10, clock_timestamp() + $4 * interval '1 second', $5, $6)
       RETURNING id`,
      [buyerId, RESERVE_PAISE, startIn, endIn, state, CURRENT_TC_VERSION],
    );
    return r.rows[0]!.id;
  }

  async function invite(auctionId: Id, sellerId: Id | null) {
    await pool.query(
      `INSERT INTO invitations (auction_id, seller_id, token_hash, expires_at, used_at)
       VALUES ($1, $2, $3, clock_timestamp() + interval '72 hours', CASE WHEN $2::uuid IS NULL THEN NULL ELSE clock_timestamp() END)`,
      [auctionId, sellerId, createHash('sha256').update(randomBytes(32)).digest('hex')],
    );
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await provisionSchema(schema);
    buyerId = await seedBuyer(pool, 't08.buyer.a@example.com', password);
    await seedBuyer(pool, 't08.buyer.b@example.com', password);
    const config: Config = {
      databaseUrl: 'unused', sessionSecret: randomBytes(32).toString('hex'), appOrigin: ORIGIN, port: 0,
      isProduction: false,
    };
    ctx = createContext(config, pool, createLogger({ write: () => undefined }));
    base = await startServer(ctx);
    buyerCookie = await login('t08.buyer.a@example.com');
    otherBuyerCookie = await login('t08.buyer.b@example.com');
    for (let n = 1; n <= 5; n++) sellers.push(await addSeller(n));
    await profile(sellers[0]!, 'approved');
    await profile(sellers[1]!, 'approved');
    await profile(sellers[2]!, 'pending');
    await profile(sellers[3]!, 'rejected');
    // sellers[4] is never invited
  }, 60_000);

  afterAll(async () => {
    for (const s of sockets) s.disconnect();
    for (const { io, http } of servers) {
      await new Promise<void>((resolve) => void io.close(() => resolve()));
      http.closeAllConnections();
    }
    await dropSchema(schema);
    await pool.end();
  });

  it('rejects handshakes without a session or from another origin (SEC-011, SEC-015)', async () => {
    await expect(open(null)).rejects.toThrow();
    await expect(open(buyerCookie, 'https://evil.example')).rejects.toThrow();
    await expect(open('sid=s%3Aforged.signature')).rejects.toThrow();
    const ok = await open(buyerCookie);
    expect(ok.connected).toBe(true);
    // Long-polling handshake (the browser default before upgrade) gets the same checks.
    await expect(open(null, ORIGIN, base, 'polling')).rejects.toThrow();
    await expect(open(buyerCookie, 'https://evil.example', base, 'polling')).rejects.toThrow();
    expect((await open(buyerCookie, ORIGIN, base, 'polling')).connected).toBe(true);
  });

  it('join checks access from the DB: 404 not invited, 403 other buyer, invalid input (SEC-010)', async () => {
    const id = await addAuction();
    await invite(id, sellers[0]!.id);
    const outsider = await open(sellers[4]!.cookie);
    expect(await join(outsider, id)).toEqual({ ok: false, error: 'not_found' });
    expect(await join(outsider, randomUUID())).toEqual({ ok: false, error: 'not_found' });
    expect(await join(outsider, 'not-a-uuid')).toEqual({ ok: false, error: 'invalid_input' });
    const otherBuyer = await open(otherBuyerCookie);
    expect(await join(otherBuyer, id)).toEqual({ ok: false, error: 'forbidden' });
    // A seller with an accepted invite to a draft sees nothing (as on the seller home page).
    const draft = await addAuction('draft', 3600, 7200);
    await invite(draft, sellers[0]!.id);
    const s1 = await open(sellers[0]!.cookie);
    expect(await join(s1, draft)).toEqual({ ok: false, error: 'not_found' });

    expect((await http('GET', `/auctions/${id}/snapshot`, sellers[4]!.cookie)).status).toBe(404);
    expect((await http('GET', `/auctions/${id}/snapshot`, otherBuyerCookie)).status).toBe(403);
    expect((await http('GET', `/auctions/${draft}/snapshot`, sellers[0]!.cookie)).status).toBe(404);
    const own = await http('GET', `/auctions/${id}/snapshot`, sellers[0]!.cookie);
    expect(own.status).toBe(200);
    expect(own.headers.get('cache-control')).toBe('no-store');
  });

  it('full auction: seq per change, filtered payloads, no leaks to any seller (SEC-013, SEC-030..033)', async () => {
    const id = await addAuction('scheduled', -1, 600);
    for (const s of sellers.slice(0, 4)) await invite(id, s.id);
    await invite(id, null); // an open link: shows as "invited" to the buyer only
    for (const s of sellers.slice(0, 2)) {
      expect((await http('POST', `/auctions/${id}/accept-rules`, s.cookie, { tcVersion: CURRENT_TC_VERSION })).status).toBe(204);
    }

    // Everything each seller receives: socket events, acks and HTTP snapshot bodies.
    const received = new Map<Id, unknown[]>();
    const updates = new Map<string, AuctionUpdate[]>();
    const clients = new Map<string, Client>();
    const joinAcks = new Set<AuctionUpdate>();
    for (const [key, cookie] of [['buyer', buyerCookie], ...sellers.slice(0, 4).map((s) => [s.id, s.cookie])] as const) {
      const socket = await open(cookie);
      const list: AuctionUpdate[] = [];
      socket.on('auction:update', (u) => void list.push(u));
      updates.set(key, list);
      clients.set(key, socket);
      const ack = await join(socket, id);
      expect(ack.ok).toBe(true);
      if (ack.ok) {
        list.push(ack.update);
        joinAcks.add(ack.update);
      }
      if (key !== 'buyer') received.set(key, [ack]);
    }
    const [s1, s2, s3, s4] = sellers.map((s) => clients.get(s.id)!);
    const record = (sellerId: Id, value: unknown) => received.get(sellerId)!.push(value);
    const lastSeq = (key: string) => updates.get(key)!.at(-1)!.seq;

    // Start (sweeper path) broadcasts to everyone.
    const before = lastSeq('buyer');
    await startIfDue(ctx, id);
    await waitFor(() => lastSeq('buyer') > before && lastSeq(sellers[3]!.id) > before);
    expect(updates.get('buyer')!.at(-1)!.snapshot.state).toBe('live');

    // Bids over the socket: placer gets the ack after commit, everyone gets a new seq.
    for (const [socket, seller, amount] of [[s1, sellers[0]!, '9900'], [s2, sellers[1]!, '9800'], [s1, sellers[0]!, '9700']] as const) {
      const seqBefore = lastSeq('buyer');
      const outcome = await bid(socket!, bidOf(id, amount));
      record(seller.id, outcome);
      expect(outcome).toMatchObject({ accepted: true });
      await waitFor(() => lastSeq('buyer') > seqBefore && lastSeq(sellers[1]!.id) > seqBefore);
    }
    // Rejections: pending seller, rejected seller, extra keys, buyer, below-step price.
    record(sellers[2]!.id, await bid(s3!, bidOf(id, '9000')));
    record(sellers[3]!.id, await bid(s4!, bidOf(id, '9000')));
    expect(received.get(sellers[2]!.id)!.at(-1)).toMatchObject({ accepted: false, reason: 'not_approved' });
    expect(received.get(sellers[3]!.id)!.at(-1)).toMatchObject({ accepted: false, reason: 'not_approved' });
    expect(await bid(s1!, bidOf(id, '9000', { sellerId: sellers[1]!.id }))).toMatchObject({ reason: 'invalid_input' });
    expect(await bid(s1!, bidOf(id, '9000.123'))).toMatchObject({ reason: 'invalid_input' });
    expect(await bid(clients.get('buyer')!, bidOf(id, '9000'))).toMatchObject({ reason: 'not_invited' });
    const low = await bid(s2!, bidOf(id, '9695'));
    record(sellers[1]!.id, low);
    expect(low).toMatchObject({ accepted: false, reason: 'l1_step', nextValidPaise: 969_000 });

    // Seller views right now.
    const s2View = updates.get(sellers[1]!.id)!.at(-1)!.snapshot;
    expect(s2View).toMatchObject({ view: 'seller', ownBestPaise: 980_000, ownRank: 2, l1Paise: 970_000, gapPaise: 10_000 });
    const pendingView = updates.get(sellers[2]!.id)!.at(-1)!.snapshot;
    expect(pendingView.view).toBe('seller_restricted');
    const buyerView = updates.get('buyer')!.at(-1)!.snapshot;
    expect(buyerView).toMatchObject({ view: 'buyer', reservePaise: RESERVE_PAISE, l1Paise: 970_000, approvedCount: 2 });
    if (buyerView.view === 'buyer') {
      expect(buyerView.sellers.map((r) => r.status).sort()).toEqual(['approved', 'approved', 'invited', 'pending', 'rejected']);
    }

    // Approval while live: the seller's next update switches to the full view.
    const seqApprove = lastSeq(sellers[2]!.id);
    expect((await http('POST', `/auctions/${id}/sellers/${sellers[2]!.id}/approve`, buyerCookie, {})).status).toBe(204);
    await waitFor(() => lastSeq(sellers[2]!.id) > seqApprove);
    expect(updates.get(sellers[2]!.id)!.at(-1)!.snapshot).toMatchObject({ view: 'seller', ownRank: null, l1Paise: 970_000 });

    // HTTP snapshots (gap resync path) are part of the seller traffic too.
    for (const s of sellers.slice(0, 4)) {
      const res = await http('GET', `/auctions/${id}/snapshot`, s.cookie);
      expect(res.status).toBe(200);
      record(s.id, await res.json());
    }

    // Close (L1 at or below the reserve: awarded); then every room gets the end state.
    const seqClose = lastSeq('buyer');
    await pool.query(`UPDATE auctions SET end_at = clock_timestamp() - interval '1 millisecond' WHERE id = $1`, [id]);
    await closeIfDue(ctx, id);
    await waitFor(() => sellers.slice(0, 4).every((s) => lastSeq(s.id) > seqClose));
    const closed = updates.get(sellers[0]!.id)!.at(-1)!.snapshot;
    expect(closed).toMatchObject({ state: 'awarded', l1Paise: null, feed: [], ownRank: 1 });
    expect(await bid(s1!, bidOf(id, '9000'))).toMatchObject({ accepted: false, reason: 'ended' });

    // Broadcast seq strictly increases on every socket (no duplicates, no reordering). The join ack is left
    // out: the server joins the room before reading, so a broadcast may repeat its seq (the client drops it).
    for (const list of updates.values()) {
      const seqs = list.filter((u) => !joinAcks.has(u)).map((u) => u.seq);
      expect(seqs).toEqual([...new Set(seqs)].sort((a, b) => a - b));
      expect(list.every((u) => u.seq === u.snapshot.seq && u.serverTime === u.snapshot.serverTime)).toBe(true);
    }

    // Pending/rejected sellers never got price, rank or feed data while restricted (SEC-013).
    for (const u of updates.get(sellers[3]!.id)!) {
      expect(u.snapshot.view).toBe('seller_restricted');
      expect(JSON.stringify(u)).not.toMatch(/Paise|"feed"|Rank/);
    }

    // Leak test (SEC-033): no other seller identifier and no reserve value anywhere in seller traffic.
    for (const self of sellers.slice(0, 4)) {
      for (const u of updates.get(self.id)!) received.get(self.id)!.push(u);
      const text = JSON.stringify(received.get(self.id));
      expect(text).toContain(self.id === sellers[0]!.id ? '"ownRank":1' : '"seq"'); // sanity: we captured data
      expect(text).not.toContain('pendingCount'); // buyer-only list field (CR-2)
      expect(text).not.toContain(String(RESERVE_PAISE));
      expect(text).not.toContain(paiseToRupee(RESERVE_PAISE));
      for (const other of sellers.filter((s) => s.id !== self.id)) {
        for (const value of [other.id, other.email, other.company, other.gstin, other.contactName, other.phone]) {
          expect(text, `seller ${self.email} saw ${value}`).not.toContain(value);
        }
      }
    }
  }, 60_000);

  it('cancel is published to the rooms with the reason', async () => {
    const id = await addAuction('live', -1, 600);
    await invite(id, sellers[0]!.id);
    const s = await open(sellers[0]!.cookie);
    const got: AuctionUpdate[] = [];
    s.on('auction:update', (u) => void got.push(u));
    const ack = await join(s, id);
    expect(ack.ok).toBe(true);
    const reason = 'Requirement withdrawn by plant';
    expect((await http('POST', `/auctions/${id}/cancel`, buyerCookie, { reason })).status).toBe(200);
    await waitFor(() => got.some((u) => u.snapshot.state === 'cancelled'));
    expect(got.at(-1)!.snapshot).toMatchObject({ state: 'cancelled', cancelReason: reason });
    if (ack.ok) expect(got.at(-1)!.seq).toBeGreaterThan(ack.update.seq);
  });

  it('limits sockets per user per auction and place_bid rate (SEC-046)', async () => {
    const id = await addAuction('live', -1, 600);
    await invite(id, sellers[1]!.id);
    const acks: JoinAck[] = [];
    for (let i = 0; i < 4; i++) acks.push(await join(await open(sellers[1]!.cookie), id));
    expect(acks.slice(0, 3).every((a) => a.ok)).toBe(true);
    expect(acks[3]).toEqual({ ok: false, error: 'rate_limited' });

    const s = await open(sellers[1]!.cookie);
    const outcomes = await Promise.all(Array.from({ length: 15 }, () => bid(s, { bad: true })));
    expect(outcomes.filter((o) => !o.accepted && o.reason === 'rate_limited').length).toBeGreaterThanOrEqual(4);
  });

  it('logout ends socket access; engine failures map to service_unavailable', async () => {
    const cookie = await login(sellers[0]!.email);
    const s = await open(cookie);
    // Listen first: since L02 (SEC-103) logout itself disconnects the socket.
    const disconnected = new Promise<void>((resolve) => s.once('disconnect', () => resolve()));
    expect((await http('POST', '/logout', cookie, {})).status).toBe(204);
    void join(s, randomUUID()).catch(() => undefined);
    await disconnected;

    const failing = await startServer(ctx, { placeBid: async () => { throw new Error('connection terminated'); } });
    const id = await addAuction('live', -1, 600);
    await invite(id, sellers[0]!.id);
    const f = await open(await login(sellers[0]!.email, failing), ORIGIN, failing);
    expect(await bid(f, bidOf(id, '9000'))).toMatchObject({ accepted: false, reason: 'service_unavailable' });
  });
});

function paiseToRupee(paise: number): string {
  return `${Math.floor(paise / 100)}.${String(paise % 100).padStart(2, '0')}`;
}

