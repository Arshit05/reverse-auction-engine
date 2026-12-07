// L07G helpers (tester): production build + local HTTPS proxy whose WebSockets can be cut, users seeded
// directly, an API client that records every response, and DB time travel. Use only on a scratch database:
//   SCRATCH_DB=l07g_scratch node --env-file=.env tests/e2e/scratch-db.ts run tests/e2e/l07g-gate.ts <certDir>
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createWriteStream, readFileSync, type WriteStream } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as createHttpsServer, type Server } from 'node:https';
import { connect as netConnect, type Socket as NetSocket } from 'node:net';
import { join } from 'node:path';
import pg from 'pg';
import { io as connectSocket, type Socket } from 'socket.io-client';
import { hashPassword } from '../../src/server/auth/password.ts';
import { seedBuyer } from '../../scripts/seed-buyer.ts';

export type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
export const API_PORT = Number(process.env.L07G_API_PORT ?? 3310);
export const PROXY_PORT = Number(process.env.L07G_PROXY_PORT ?? 8450);
export const ORIGIN = `https://localhost:${PROXY_PORT}`;
export const BACKEND = `http://127.0.0.1:${API_PORT}`;
export const TAG = randomBytes(3).toString('hex');
export const PASSWORD = `l07g-${randomBytes(12).toString('base64url')}`;
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export let failures = 0;
export const rec = (id: string, pass: boolean, detail: unknown = '') => {
  if (!pass) failures += 1;
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`.slice(0, 700));
};
export const note = (id: string, detail: unknown) =>
  console.log(`NOTE ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`.slice(0, 900));

export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 8 });

// ---------------------------------------------------------------- server + proxy
let server: ChildProcess | null = null;
let proxy: Server | null = null;
let log: WriteStream | null = null;
let blockUpgrades = false;
const upgraded = new Set<NetSocket>();

export async function startServer(logFile: string) {
  const env: Record<string, string | undefined> = { ...process.env, NODE_ENV: 'production', APP_ORIGIN: ORIGIN, PORT: String(API_PORT) };
  delete env.TEST_DATABASE_URL;
  delete env.TEST_MIGRATION_DATABASE_URL;
  log ??= createWriteStream(logFile);
  server = spawn(process.execPath, ['dist/server/index.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout!.pipe(log, { end: false });
  server.stderr!.pipe(log, { end: false });
  for (let i = 0; i < 100; i += 1) {
    try { if ((await fetch(`${BACKEND}/healthz`)).ok) return; } catch { /* not up yet */ }
    await sleep(100);
  }
  throw new Error('server did not start');
}
export async function stopServer() {
  const s = server;
  server = null;
  if (!s) return;
  await new Promise<void>((resolve) => { s.once('exit', () => resolve()); s.kill('SIGKILL'); });
}
export const serverPid = () => server?.pid;

export async function startProxy(certDir: string) {
  const tls = { key: readFileSync(join(certDir, 'key.pem')), cert: readFileSync(join(certDir, 'cert.pem')) };
  proxy = createHttpsServer(tls, (req, res) => {
    const headers = { ...req.headers, 'x-forwarded-for': String(req.headers['x-forwarded-for'] ?? '127.0.0.1'), 'x-forwarded-proto': 'https' };
    const up = httpRequest({ host: '127.0.0.1', port: API_PORT, method: req.method, path: req.url, headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  proxy.on('upgrade', (req, socket, head) => {
    if (blockUpgrades) return void socket.destroy();
    const up = netConnect(API_PORT, '127.0.0.1', () => {
      let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
      for (const [k, v] of Object.entries({ ...req.headers, 'x-forwarded-proto': 'https' })) {
        for (const value of Array.isArray(v) ? v : [v]) if (value !== undefined) raw += `${k}: ${value}\r\n`;
      }
      up.write(`${raw}\r\n`);
      if (head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    upgraded.add(socket as NetSocket);
    socket.on('close', () => { upgraded.delete(socket as NetSocket); up.destroy(); });
    up.on('close', () => socket.destroy());
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  });
  await new Promise<void>((r) => proxy!.listen(PROXY_PORT, '127.0.0.1', () => r()));
}
export function cutSockets() {
  blockUpgrades = true;
  for (const s of upgraded) s.destroy();
}
export const restoreSockets = () => { blockUpgrades = false; };
export async function stopAll() {
  await stopServer();
  for (const s of upgraded) s.destroy();
  proxy?.closeAllConnections();
  proxy?.close();
  log?.end();
  await pool.end();
}

// ---------------------------------------------------------------- users and API
let ipN = 0;
export class Api {
  cookie = '';
  id = '';
  email = '';
  readonly ip = `10.${(ipN >> 16) % 250}.${(ipN >> 8) % 250}.${(ipN++ % 250) + 1}`;
  /** Every response body and socket event this client received (leak test). */
  readonly seen: { what: string; raw: string }[] = [];
  async call(method: string, path: string, body?: unknown, extra: Record<string, string> = {}) {
    const headers: Record<string, string> = { Origin: ORIGIN, 'X-Forwarded-For': this.ip, 'X-Forwarded-Proto': 'https', ...extra };
    if (this.cookie) headers.Cookie = this.cookie;
    if (body !== undefined) headers['Content-Type'] ??= 'application/json';
    const res = await fetch(`${BACKEND}/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const sid = res.headers.getSetCookie().find((c) => c.startsWith('__Host-sid='));
    if (sid) this.cookie = sid.split(';')[0]!;
    const raw = await res.text();
    this.seen.push({ what: `${method} ${path} ${res.status}`, raw: raw + JSON.stringify([...res.headers].filter(([k]) => k !== 'set-cookie')) });
    let parsed: Json | null = null;
    try { parsed = raw ? (JSON.parse(raw) as Json) : null; } catch { parsed = null; }
    return { status: res.status, body: parsed, raw, err: (parsed?.error ?? '') as string };
  }
  async login() {
    const r = await this.call('POST', '/login', { email: this.email, password: PASSWORD });
    if (r.status >= 300) throw new Error(`login ${this.email}: ${r.status}`);
    return this;
  }
  async socket(): Promise<Socket> {
    const s = connectSocket(BACKEND, { transports: ['websocket'], reconnection: false, forceNew: true, extraHeaders: { Origin: ORIGIN, Cookie: this.cookie } });
    s.onAny((event: string, ...args: unknown[]) => this.seen.push({ what: `socket ${event}`, raw: JSON.stringify(args) }));
    await new Promise<void>((res, rej) => { s.once('connect', () => res()); s.once('connect_error', rej); });
    return s;
  }
}
export const emit = async (api: Api, s: Socket, event: string, payload: unknown) => {
  const ack = (await s.timeout(8000).emitWithAck(event, payload)) as Json;
  api.seen.push({ what: `ack ${event}`, raw: JSON.stringify(ack) });
  return ack;
};
export const bid = (api: Api, s: Socket, auctionId: string, amount: string) =>
  emit(api, s, 'place_bid', { auctionId, amount, requestId: randomUUID(), confirmedUnusual: false });

let n = 0;
export async function buyer(displayName: string | null = `Buyer ${TAG} ${n}`): Promise<Api> {
  n += 1;
  const a = new Api();
  a.email = `l07g.b${n}.${TAG}@example.com`;
  a.id = await seedBuyer(pool, a.email, PASSWORD, displayName ?? undefined);
  return a.login();
}
let hash: string | null = null;
export async function seller(): Promise<Api> {
  n += 1;
  const a = new Api();
  a.email = `l07g.s${n}.${TAG}@example.com`;
  hash ??= await hashPassword(PASSWORD);
  const r = await pool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, role, created_via) VALUES ($1, $2, 'seller', 'invite') RETURNING id`,
    [a.email, hash],
  );
  a.id = r.rows[0]!.id;
  return a.login();
}
export const profile = (company: string, i = 1) => ({
  companyName: company, gstin: `27ABCDE${String(1000 + (i % 9000))}F1Z5`, contactName: `Contact ${company}`.slice(0, 100), contactPhone: `98${String(10000000 + i)}`,
});

export const future = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
export const must = (r: { status: number; raw: string }, ok: number, what: string) => {
  if (r.status !== ok) throw new Error(`${what}: ${r.status} ${r.raw.slice(0, 200)}`);
};
export const auctionBody = (over: Json = {}) => ({
  product: 'Copper wire', qty: 100, unit: 'kg', deliveryTerms: 'Delivered to plant.', ceiling: '1000.00', reserve: null,
  step: '1.00', startAt: future(60), durationMin: 30, visibility: 'listed', ...over,
});
export async function create(b: Api, over: Json = {}): Promise<string> {
  const r = await b.call('POST', '/auctions', auctionBody(over));
  must(r, 201, 'create');
  return String(r.body!.id);
}
export async function listed(b: Api, over: Json = {}): Promise<string> {
  const id = await create(b, over);
  must(await b.call('POST', `/auctions/${id}/publish`, {}), 204, 'publish');
  return id;
}
export const ask = (s: Api, auctionId: string, company = 'Acme Co', i = 1) =>
  s.call('POST', `/auctions/${auctionId}/join-requests`, { profile: profile(company, i), consent: true });
export async function requestsOf(b: Api, auctionId: string): Promise<Json[]> {
  return (await b.call('GET', `/auctions/${auctionId}/requests`)).body!.requests as Json[];
}
export async function approve(b: Api, auctionId: string, company: string) {
  const r = (await requestsOf(b, auctionId)).find((x) => x.profile.companyName === company)!;
  return b.call('POST', `/auctions/${auctionId}/requests/${r.id}/approve`, {});
}
export async function acceptRules(s: Api, auctionId: string) {
  const t = await s.call('GET', `/auctions/${auctionId}/terms`);
  must(t, 200, 'terms');
  const tcVersion = String(t.body!.tcVersion ?? t.body!.version ?? '');
  must(await s.call('POST', `/auctions/${auctionId}/accept-rules`, { tcVersion }), 204, 'accept-rules');
}
export async function inviteToken(b: Api, auctionId: string) {
  const r = await b.call('POST', `/auctions/${auctionId}/invites`, {});
  must(r, 201, 'invite');
  return String(r.body!.url).split('/invite/')[1]!;
}
export const claim = (s: Api, token: string, company: string, i = 1) =>
  s.call('POST', `/invites/${token}/claim`, { profile: profile(company, i), consent: true });

/** Time travel (scratch database only): moves start (and end) relative to the DB clock. */
export async function setStart(auctionId: string, secondsFromNow: number) {
  await pool.query(
    `UPDATE auctions SET start_at = clock_timestamp() + make_interval(secs => $2),
       end_at = clock_timestamp() + make_interval(secs => $2) + make_interval(mins => duration_min) WHERE id = $1`,
    [auctionId, secondsFromNow],
  );
}
export const stateOf = async (auctionId: string) =>
  String((await pool.query('SELECT state FROM auctions WHERE id = $1', [auctionId])).rows[0].state);
export async function waitState(auctionId: string, state: string, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if ((await stateOf(auctionId)) === state) return true;
    await sleep(100);
  }
  return false;
}
export const sqlFails = (sql: string, params: unknown[] = []) => pool.query(sql, params).then(() => false, () => true);
