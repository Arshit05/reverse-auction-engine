// L02 (rev 9, FR-79) against Postgres: notifications REST, socket push after commit, logout and
// re-validation disconnects, start-check and Listed-cancel wiring. SECURITY AC 38, 39, 40 (events that
// L03 emits are exercised through addNotifications). Needs TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL.
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedBuyer } from '../../scripts/seed-buyer.ts';
import { createApp } from '../../src/server/app.ts';
import { hashPassword } from '../../src/server/auth/password.ts';
import type { Config } from '../../src/server/config.ts';
import { createContext, type AppContext } from '../../src/server/context.ts';
import { withTransaction } from '../../src/server/db.ts';
import { placeBid } from '../../src/server/engine/bid.ts';
import { cancelAuction } from '../../src/server/engine/cancel.ts';
import { startIfDue } from '../../src/server/engine/close.ts';
import { createLogger } from '../../src/server/logger.ts';
import { addNotifications, type NewNotification } from '../../src/server/notifications.ts';
import { attachRealtime, type RealtimeServer } from '../../src/server/realtime/index.ts';
import type {
  ClientToServerEvents, Id, NotificationItem, NotificationList, NotificationType, ServerToClientEvents,
} from '../../src/shared/types.ts';
import { dropSchema, provisionSchema } from '../helpers/schema.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const url = process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.TEST_MIGRATION_DATABASE_URL;
const ORIGIN = 'http://localhost:5173';
const TC = 'tc-v1';
const ITEM_KEYS = ['auctionId', 'createdAt', 'id', 'params', 'read', 'type'];
const ALL_TYPES: NotificationType[] = [
  'join_request_received', 'join_request_approved', 'join_request_rejected', 'join_request_lapsed',
  'auction_waiting', 'auction_rescheduled', 'auction_cancelled',
];
type Client = Socket<ServerToClientEvents, ClientToServerEvents>;

describe.skipIf(!url || !ownerUrl)('notifications backend (L02)', () => {
  const schema = `l02_${randomBytes(6).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');
  const sockets: Client[] = [];
  const servers: { http: HttpServer; io: RealtimeServer }[] = [];
  let pool: pg.Pool;
  let ctx: AppContext;
  let base: string;
  let hash: string;
  let buyer: { id: Id; email: string; cookie: string };
  let otherBuyer: { id: Id; email: string; cookie: string };

  async function startServer(revalidateMs?: number) {
    const http = createServer(createApp(ctx));
    const io = attachRealtime(http, ctx, { placeBid, revalidateMs });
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
    return res.headers.getSetCookie().find((c) => c.startsWith('sid='))!.split(';')[0]!;
  }

  const api = (method: string, path: string, cookie: string, body?: unknown, at = base) =>
    fetch(`${at}/api${path}`, {
      method,
      headers: { Cookie: cookie, Origin: ORIGIN, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const list = async (cookie: string, query = ''): Promise<NotificationList> => {
    const res = await api('GET', `/notifications${query}`, cookie);
    expect(res.status).toBe(200);
    return (await res.json()) as NotificationList;
  };

  function open(cookie: string, at = base): Promise<Client> {
    const socket: Client = connect(at, {
      transports: ['websocket'], reconnection: false, forceNew: true,
      extraHeaders: { Origin: ORIGIN, Cookie: cookie },
    });
    sockets.push(socket);
    return new Promise((resolve, reject) => {
      socket.once('connect', () => resolve(socket));
      socket.once('connect_error', reject);
    });
  }

  const collect = (socket: Client) => {
    const got: NotificationItem[] = [];
    socket.on('notification:new', (item) => void got.push(item));
    return got;
  };

  async function waitFor(check: () => boolean, ms = 5000) {
    const until = Date.now() + ms;
    while (!check()) {
      if (Date.now() > until) throw new Error('timed out waiting');
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  const addUser = async (role: 'seller' | 'buyer') => {
    const email = `l02.${role}.${randomBytes(4).toString('hex')}@example.com`;
    const r = await pool.query<{ id: Id }>(
      `INSERT INTO users (email, password_hash, role) VALUES ($1, $2, $3) RETURNING id`, [email, hash, role],
    );
    return { id: r.rows[0]!.id, email, cookie: await login(email) };
  };

  const addAuction = async (opts: { visibility?: string; state?: string; startIn?: number } = {}) => {
    const r = await pool.query<{ id: Id }>(
      `INSERT INTO auctions (buyer_id, product, qty, unit, delivery_terms, ceiling_paise, reserve_paise, step_paise,
         start_at, duration_min, end_at, state, tc_version, visibility)
       VALUES ($1, 'Copper rods', 10, 'kg', 'Delivered Pune', 1000000, 876543, 1000,
         clock_timestamp() + $2 * interval '1 second', 10,
         clock_timestamp() + ($2 + 600) * interval '1 second', $3, $4, $5)
       RETURNING id`,
      [buyer.id, opts.startIn ?? -1, opts.state ?? 'scheduled', TC, opts.visibility ?? 'listed'],
    );
    return r.rows[0]!.id;
  };

  const invite = (auctionId: Id, sellerId: Id) =>
    pool.query(
      `INSERT INTO invitations (auction_id, seller_id, token_hash, expires_at, used_at, rules_accepted_at, tc_version_accepted)
       VALUES ($1, $2, $3, clock_timestamp() + interval '1 day', clock_timestamp(), clock_timestamp(), $4)`,
      [auctionId, sellerId, randomBytes(32).toString('hex'), TC],
    );
  const approvedPair = (sellerId: Id) =>
    pool.query(
      `INSERT INTO seller_profiles (seller_id, buyer_id, company_name, gstin, contact_name, contact_phone, status)
       VALUES ($1, $2, 'Secret Traders Pvt Ltd', '27AAAAA0000A1Z5', 'Hidden Person', '9999999999', 'approved')`,
      [sellerId, buyer.id],
    );
  const openRequest = async (auctionId: Id, sellerId: Id, status = 'requested') => {
    const r = await pool.query<{ id: Id }>(
      `INSERT INTO join_requests (auction_id, seller_id, company_name, gstin, contact_name, contact_phone,
         status, reject_reason, decided_at)
       VALUES ($1, $2, 'Secret Traders Pvt Ltd', '27BBBBB0000B1Z5', 'Hidden Person', '8888888888', $3,
         CASE WHEN $3 = 'rejected' THEN 'Not a fit for this lot' END,
         CASE WHEN $3 = 'requested' THEN NULL ELSE clock_timestamp() END) RETURNING id`,
      [auctionId, sellerId, status],
    );
    return r.rows[0]!.id;
  };

  /** Writes notifications through the helper in a transaction, then pushes after commit (the L03 pattern). */
  const emit = async (rows: NewNotification[]) => {
    const inserted = await withTransaction(pool, (c) => addNotifications(c, rows));
    ctx.notify(inserted);
    return inserted;
  };
  const note = (userId: Id, auctionId: Id, type: NotificationType = 'join_request_received', key: string = randomUUID()) =>
    ({ userId, type, auctionId, params: { product: 'Copper rods' }, dedupeKey: key });

  const sidOf = (cookie: string) => decodeURIComponent(cookie.slice('sid='.length)).slice(2).split('.')[0]!;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await provisionSchema(schema);
    hash = await hashPassword(password);
    const config: Config = {
      databaseUrl: 'unused', sessionSecret: randomBytes(32).toString('hex'), appOrigin: ORIGIN, port: 0,
      isProduction: false,
    };
    ctx = createContext(config, pool, createLogger({ write: () => undefined }));
    base = await startServer();
    const buyerEmail = `l02.buyer.${randomBytes(4).toString('hex')}@example.com`;
    buyer = { id: await seedBuyer(pool, buyerEmail, password), email: buyerEmail, cookie: '' };
    buyer.cookie = await login(buyerEmail);
    const otherEmail = `l02.buyer2.${randomBytes(4).toString('hex')}@example.com`;
    otherBuyer = { id: await seedBuyer(pool, otherEmail, password), email: otherEmail, cookie: '' };
    otherBuyer.cookie = await login(otherEmail);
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

  it('lists own rows only, newest first, with keyset paging and unread count (AC 38)', async () => {
    const a = await addAuction({ state: 'draft', startIn: 3600 });
    const seller = await addUser('seller');
    for (let i = 0; i < 5; i++) await emit([note(seller.id, a)]);
    await emit([note(otherBuyer.id, a)]);

    const all = await list(seller.cookie);
    expect(all.items).toHaveLength(5);
    expect(all.unreadCount).toBe(5);
    const order = all.items.map((i) => i.createdAt);
    expect([...order].sort().reverse()).toEqual(order);

    const page1 = await list(seller.cookie, '?limit=2');
    const page2 = await list(seller.cookie, `?limit=2&before=${page1.items[1]!.id}`);
    const page3 = await list(seller.cookie, `?limit=2&before=${page2.items[1]!.id}`);
    expect([...page1.items, ...page2.items, ...page3.items].map((i) => i.id)).toEqual(all.items.map((i) => i.id));

    // Another user's id as a cursor matches nothing; bad queries are 400; no auth is 401.
    const theirs = (await list(otherBuyer.cookie)).items[0]!;
    expect((await list(seller.cookie, `?before=${theirs.id}`)).items).toEqual([]);
    for (const q of ['?limit=0', '?limit=51', '?before=nope', '?userId=x']) {
      expect((await api('GET', `/notifications${q}`, seller.cookie)).status).toBe(400);
    }
    expect((await api('GET', '/notifications', '')).status).toBe(401);
    expect((await api('GET', '/notifications', seller.cookie)).headers.get('cache-control')).toBe('no-store');
  });

  it('marks read own items only; any other id gets the same 404 (AC 38)', async () => {
    const a = await addAuction({ state: 'draft', startIn: 3600 });
    const seller = await addUser('seller');
    const [mine] = await emit([note(seller.id, a)]);
    const [theirs] = await emit([note(otherBuyer.id, a)]);

    const foreign = await api('POST', `/notifications/${theirs!.item.id}/read`, seller.cookie, {});
    const unknown = await api('POST', `/notifications/${randomUUID()}/read`, seller.cookie, {});
    const malformed = await api('POST', '/notifications/not-a-uuid/read', seller.cookie, {});
    expect([foreign.status, unknown.status, malformed.status]).toEqual([404, 404, 404]);
    const bodies = await Promise.all([foreign.json(), unknown.json(), malformed.json()]);
    expect(bodies[0]).toEqual(bodies[1]);
    expect(bodies[1]).toEqual(bodies[2]);
    expect((await list(otherBuyer.cookie)).items.find((i) => i.id === theirs!.item.id)!.read).toBe(false);

    expect((await api('POST', `/notifications/${mine!.item.id}/read`, seller.cookie, { x: 1 })).status).toBe(400);
    const withoutOrigin = await fetch(`${base}/api/notifications/${mine!.item.id}/read`, {
      method: 'POST', headers: { Cookie: seller.cookie, 'Content-Type': 'application/json' }, body: '{}',
    });
    expect(withoutOrigin.status).toBe(403); // SEC-015

    // Other tabs of the same user get notification:read; other users do not.
    const tab = await open(seller.cookie);
    const stranger = await open(otherBuyer.cookie);
    const reads: Id[] = [];
    const strangerReads: Id[] = [];
    tab.on('notification:read', ({ id }) => void reads.push(id));
    stranger.on('notification:read', ({ id }) => void strangerReads.push(id));
    expect((await api('POST', `/notifications/${mine!.item.id}/read`, seller.cookie, {})).status).toBe(204);
    expect((await api('POST', `/notifications/${mine!.item.id}/read`, seller.cookie, {})).status).toBe(204); // idempotent
    await waitFor(() => reads.length === 1);
    const after = await list(seller.cookie);
    expect(after.unreadCount).toBe(0);
    expect(after.items[0]!.read).toBe(true);
    await new Promise((r) => setTimeout(r, 200));
    expect(reads).toEqual([mine!.item.id]);
    expect(strangerReads).toEqual([]);
  });

  it('app role cannot delete notifications or update other columns (AC 38)', async () => {
    const a = await addAuction({ state: 'draft', startIn: 3600 });
    const [row] = await emit([note(otherBuyer.id, a)]);
    await expect(pool.query('DELETE FROM notifications WHERE id = $1', [row!.item.id])).rejects.toThrow(/permission denied/);
    await expect(pool.query('UPDATE notifications SET user_id = $2 WHERE id = $1', [row!.item.id, buyer.id]))
      .rejects.toThrow(/permission denied/);
  });

  it('dedupes by (user, key): retries insert and push nothing new (SEC-101)', async () => {
    const a = await addAuction({ state: 'draft', startIn: 3600 });
    const seller = await addUser('seller');
    const first = await emit([note(seller.id, a, 'join_request_approved', 'jr:x:out')]);
    const again = await emit([note(seller.id, a, 'join_request_approved', 'jr:x:out')]);
    expect(first).toHaveLength(1);
    expect(again).toEqual([]);
    expect((await list(seller.cookie)).items).toHaveLength(1);
  });

  it('REST and socket payloads carry only the SEC-102 keys for every type (AC 39)', async () => {
    const a = await addAuction({ state: 'draft', startIn: 3600 });
    const seller = await addUser('seller');
    const socket = await open(seller.cookie);
    const pushed = collect(socket);
    const leaky = { price: 123456, email: buyer.email, reason: 'Secret reject reason', company: 'Secret Traders' };
    await emit(ALL_TYPES.map((type) => ({
      userId: seller.id, type, auctionId: a, dedupeKey: `${type}:${a}`,
      params: { product: 'Copper rods', startAt: '2026-12-08T10:00:00.000Z', ...(leaky as object) },
    })));
    await waitFor(() => pushed.length === ALL_TYPES.length);
    const rest = (await list(seller.cookie)).items;
    for (const item of [...pushed, ...rest]) {
      expect(Object.keys(item).sort()).toEqual(ITEM_KEYS);
      expect(Object.keys(item.params).sort()).toEqual(['product', 'startAt']);
      const text = JSON.stringify(item);
      for (const secret of ['123456', buyer.email, 'Secret', '876543', 'Hidden']) expect(text).not.toContain(secret);
    }
    expect(new Set(rest.map((i) => i.type))).toEqual(new Set(ALL_TYPES));
    const stored = await pool.query<{ params: unknown }>('SELECT params FROM notifications WHERE user_id = $1', [seller.id]);
    for (const { params } of stored.rows) expect(Object.keys(params as object).sort()).toEqual(['product', 'startAt']);
  });

  it('delivers within 2 s p95, only to the recipient (AC 40)', async () => {
    const a = await addAuction({ state: 'draft', startIn: 3600 });
    const seller = await addUser('seller');
    const other = await addUser('seller');
    const mine = collect(await open(seller.cookie));
    const theirs = collect(await open(other.cookie));
    const buyerSide = collect(await open(buyer.cookie));
    const latencies: number[] = [];
    for (let i = 0; i < 20; i++) {
      const began = Date.now();
      const [row] = await emit([note(seller.id, a)]);
      await waitFor(() => mine.some((m) => m.id === row!.item.id), 2000);
      latencies.push(Date.now() - began);
    }
    latencies.sort((x, y) => x - y);
    expect(latencies[18]!).toBeLessThan(2000);
    await new Promise((r) => setTimeout(r, 200));
    expect(mine).toHaveLength(20);
    expect(theirs).toEqual([]);
    expect(buyerSide).toEqual([]);
  });

  it('after a forced disconnect, reconnect shows the 3 missed items once with the right unread count (AC 40)', async () => {
    const a = await addAuction({ state: 'draft', startIn: 3600 });
    const seller = await addUser('seller');
    const first = await open(seller.cookie);
    first.disconnect();
    const missed = [];
    for (let i = 0; i < 3; i++) missed.push(...(await emit([note(seller.id, a)])));
    const again = await open(seller.cookie);
    const live = collect(again);
    const fetched = await list(seller.cookie); // the client refetches on every (re)connect
    expect(fetched.unreadCount).toBe(3);
    expect(fetched.items.map((i) => i.id).sort()).toEqual(missed.map((m) => m.item.id).sort());
    expect(new Set(fetched.items.map((i) => i.id)).size).toBe(3);
    await new Promise((r) => setTimeout(r, 200));
    expect(live).toEqual([]); // nothing replayed over the socket
  });

  it('logout disconnects that session\'s sockets at once; nothing more is received (AC 40, SEC-103)', async () => {
    const a = await addAuction({ state: 'draft', startIn: 3600 });
    const seller = await addUser('seller');
    const otherSession = await login(seller.email); // a second session of the same user stays connected
    const socket = await open(seller.cookie);
    const kept = await open(otherSession);
    const got = collect(socket);
    const keptGot = collect(kept);
    const closed = new Promise<void>((resolve) => socket.once('disconnect', () => resolve()));
    expect((await api('POST', '/logout', seller.cookie, {})).status).toBe(204);
    await closed;
    await emit([note(seller.id, a)]);
    await waitFor(() => keptGot.length === 1);
    expect(got).toEqual([]);
    expect(kept.connected).toBe(true);
    await expect(open(seller.cookie)).rejects.toThrow(); // the old cookie cannot reconnect
  });

  it('re-validation disconnects sockets whose session was destroyed or expired (SEC-103)', async () => {
    const fast = await startServer(100);
    const seller = await addUser('seller');
    const doomed = await login(seller.email, fast);
    const healthy = await login(seller.email, fast);
    const socket = await open(doomed, fast);
    const ok = await open(healthy, fast);
    const closed = new Promise<void>((resolve) => socket.once('disconnect', () => resolve()));
    await pool.query('DELETE FROM sessions WHERE sid = $1', [sidOf(doomed)]);
    await closed;
    await new Promise((r) => setTimeout(r, 300));
    expect(ok.connected).toBe(true);
  });

  it('start check: Waiting notifies the buyer once; Live lapses open requests and notifies those sellers', async () => {
    const buyerSide = collect(await open(buyer.cookie));
    const lone = await addUser('seller');
    const waiting = await addAuction();
    await approvedPair(lone.id);
    await invite(waiting, lone.id);
    expect(await startIfDue(ctx, waiting)).toEqual({ state: 'waiting', approvedCount: 1 });
    await waitFor(() => buyerSide.some((n) => n.auctionId === waiting));
    expect(buyerSide.filter((n) => n.auctionId === waiting).map((n) => n.type)).toEqual(['auction_waiting']);
    expect(await startIfDue(ctx, waiting)).toBeNull(); // never re-picked, no duplicate
    // Back to scheduled with the same start (the L03 reschedule will move start_at): dedupe holds.
    await pool.query(`UPDATE auctions SET state = 'scheduled' WHERE id = $1`, [waiting]);
    await startIfDue(ctx, waiting);
    expect((await list(buyer.cookie)).items.filter((n) => n.auctionId === waiting)).toHaveLength(1);

    const live = await addAuction();
    const [s1, s2, requester, rejected] = [
      await addUser('seller'), await addUser('seller'), await addUser('seller'), await addUser('seller'),
    ];
    await invite(live, s1.id);
    await invite(live, s2.id);
    await pool.query(
      `INSERT INTO seller_profiles (seller_id, buyer_id, company_name, gstin, contact_name, contact_phone, status)
       SELECT id, $2, 'Co', '27AAAAA0000A1Z5', 'N', '9999999999', 'approved' FROM unnest($1::uuid[]) AS id`,
      [[s1.id, s2.id], buyer.id],
    );
    const requesterSide = collect(await open(requester.cookie));
    const rejectedSide = collect(await open(rejected.cookie));
    const requestId = await openRequest(live, requester.id);
    await openRequest(live, rejected.id, 'rejected');
    expect(await startIfDue(ctx, live)).toEqual({ state: 'live', approvedCount: 2 });
    await waitFor(() => requesterSide.length === 1);
    expect(requesterSide[0]).toMatchObject({ type: 'join_request_lapsed', auctionId: live, params: { product: 'Copper rods' } });
    const key = await pool.query<{ dedupe_key: string }>('SELECT dedupe_key FROM notifications WHERE user_id = $1', [requester.id]);
    expect(key.rows).toEqual([{ dedupe_key: `jr:${requestId}:out` }]);
    await new Promise((r) => setTimeout(r, 200));
    expect(rejectedSide).toEqual([]);
    expect(buyerSide.filter((n) => n.auctionId === live)).toEqual([]);

    // Private start: no notification at all.
    const priv = await addAuction({ visibility: 'private' });
    expect(await startIfDue(ctx, priv)).toEqual({ state: 'live', approvedCount: null });
    expect((await pool.query('SELECT 1 FROM notifications WHERE auction_id = $1', [priv])).rowCount).toBe(0);
  });

  it('Listed cancel notifies participants and open requesters only, without the reason; Private sends none', async () => {
    const reason = 'Plant shutdown moved the need';
    const a = await addAuction({ state: 'waiting' });
    const [invited, requester, rejected, outsider] = [
      await addUser('seller'), await addUser('seller'), await addUser('seller'), await addUser('seller'),
    ];
    await invite(a, invited.id);
    await openRequest(a, requester.id);
    await openRequest(a, rejected.id, 'rejected');
    const sides = new Map([invited, requester, rejected, outsider].map((u) => [u.id, [] as NotificationItem[]]));
    for (const u of [invited, requester, rejected, outsider]) {
      const s = await open(u.cookie);
      s.on('notification:new', (item) => void sides.get(u.id)!.push(item));
    }
    expect(await cancelAuction(ctx, { userId: buyer.id, ip: '' }, a, reason)).toEqual({ ok: true });
    await waitFor(() => sides.get(invited.id)!.length === 1 && sides.get(requester.id)!.length === 1);
    for (const u of [invited, requester]) {
      const [item] = sides.get(u.id)!;
      expect(item).toMatchObject({ type: 'auction_cancelled', auctionId: a, params: { product: 'Copper rods' } });
      expect(JSON.stringify(item)).not.toContain('shutdown');
    }
    await new Promise((r) => setTimeout(r, 200));
    expect(sides.get(rejected.id)).toEqual([]);
    expect(sides.get(outsider.id)).toEqual([]);

    const priv = await addAuction({ visibility: 'private', state: 'scheduled', startIn: 3600 });
    await invite(priv, invited.id);
    expect(await cancelAuction(ctx, { userId: buyer.id, ip: '' }, priv, reason)).toEqual({ ok: true });
    expect((await pool.query('SELECT 1 FROM notifications WHERE auction_id = $1', [priv])).rowCount).toBe(0);
  });
});
