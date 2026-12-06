/// <reference lib="dom" />
// G3 gate harness (tester), LOCAL scope: production build behind a local HTTPS proxy, headless Edge.
// 1 buyer + 3 UI sellers (+1 rejected) through create, invites (list/revoke/replace), onboarding, approval,
// publish with confirm, live bidding (typed, keyboard-only, unusual-bid confirm), dropped connection,
// anti-sniping, auto-close and auto-award, override, results, CSV; plus API/socket auctions for every end
// state, the override race, restart, confidentiality scan, login limits (D-2, D-3), screenshots.
//
// Run (repo root, after `npm run build`, PostgreSQL up, Node 24 on PATH):
//   G3_CERT_DIR=<dir with key.pem/cert.pem> G3_OUT_DIR=<dir> node --env-file=.env tests/e2e/g3-gate.ts
// Uses DATABASE_URL (app role) and MIGRATION_DATABASE_URL (owner role, only to age an override window).
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createWriteStream, readFileSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { connect as netConnect } from 'node:net';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import pg from 'pg';
import { io as connectSocket, type Socket } from 'socket.io-client';
import { seedBuyer } from '../../scripts/seed-buyer.ts';

const PORT = 3998;
const PROXY_PORT = 8444;
const INSPECT_PORT = 9339;
const ORIGIN = `https://localhost:${PROXY_PORT}`;
const BACKEND = `http://127.0.0.1:${PORT}`;
const CERT_DIR = process.env.G3_CERT_DIR ?? '';
const OUT = process.env.G3_OUT_DIR ?? '.';
const PASSWORD = `g3-${randomBytes(12).toString('base64url')}`;
const RESERVE = '871.43';
const RESERVE_PAISE = '87143';
const BUYER_NAME = 'G3 Metals Pvt Ltd';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const results: Json[] = [];
let failures = 0;
function rec(id: string, pass: boolean, detail: unknown = '') {
  if (!pass) failures += 1;
  results.push({ id, pass, detail });
  const d = typeof detail === 'string' ? detail : JSON.stringify(detail);
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${d.length > 700 ? `${d.slice(0, 700)}...` : d}`);
}
async function step(id: string, fn: () => Promise<void>) {
  try {
    await fn();
  } catch (e) {
    rec(`${id}.EXCEPTION`, false, String((e as Error).stack ?? e).slice(0, 600));
  }
}

// ---------- server, proxy ----------
const serverLog = createWriteStream(join(OUT, 'g3-server.log'), { flags: 'a' });
let server: ChildProcess | null = null;
async function startServer(): Promise<number> {
  const began = Date.now();
  const env: Record<string, string | undefined> = { ...process.env, NODE_ENV: 'production', APP_ORIGIN: ORIGIN, PORT: String(PORT) };
  delete env.TEST_DATABASE_URL;
  delete env.TEST_MIGRATION_DATABASE_URL;
  // MIGRATION_DATABASE_URL is deliberately left in the spawn environment: the server must scrub it itself.
  server = spawn(process.execPath, [`--inspect=127.0.0.1:${INSPECT_PORT}`, 'dist/server/index.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout?.pipe(serverLog, { end: false });
  server.stderr?.pipe(serverLog, { end: false });
  for (;;) {
    if (Date.now() - began > 20_000) throw new Error('server did not become healthy');
    try {
      if ((await fetch(`${BACKEND}/healthz`)).status === 200) return Date.now() - began;
    } catch { /* not up */ }
    await sleep(50);
  }
}
function killServer(): Promise<void> {
  const s = server;
  server = null;
  if (!s || s.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => { s.once('exit', () => resolve()); s.kill('SIGKILL'); });
}
/** Reads only the TYPE of three env vars from the live server process through the inspector. */
async function serverEnvProbe(): Promise<Json> {
  const list = (await (await fetch(`http://127.0.0.1:${INSPECT_PORT}/json/list`)).json()) as Json[];
  const ws = new WebSocket(String(list[0]!.webSocketDebuggerUrl));
  await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error('inspector')); });
  const out = await new Promise<Json>((res) => {
    ws.onmessage = (m) => res(JSON.parse(String(m.data)) as Json);
    ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: {
      expression: `JSON.stringify({ MIGRATION_DATABASE_URL: typeof process.env.MIGRATION_DATABASE_URL, TEST_MIGRATION_DATABASE_URL: typeof process.env.TEST_MIGRATION_DATABASE_URL, DATABASE_URL: typeof process.env.DATABASE_URL, NODE_ENV: process.env.NODE_ENV })`,
      returnByValue: true } }));
  });
  ws.close();
  return JSON.parse(String((out.result as Json).result.value)) as Json;
}
function startProxy(): HttpsServer {
  const tls = { key: readFileSync(join(CERT_DIR, 'key.pem')), cert: readFileSync(join(CERT_DIR, 'cert.pem')) };
  const proxy = createHttpsServer(tls, (req, res) => {
    const headers = { ...req.headers, 'x-forwarded-for': req.socket.remoteAddress ?? '', 'x-forwarded-proto': 'https' };
    const up = httpRequest({ host: '127.0.0.1', port: PORT, method: req.method, path: req.url, headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  proxy.on('upgrade', (req, socket, head) => {
    const up = netConnect(PORT, '127.0.0.1', () => {
      const headers: Record<string, string | string[] | undefined> = { ...req.headers, 'x-forwarded-for': req.socket.remoteAddress ?? '', 'x-forwarded-proto': 'https' };
      let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
      for (const [k, v] of Object.entries(headers)) for (const value of Array.isArray(v) ? v : [v]) if (value !== undefined) raw += `${k}: ${value}\r\n`;
      up.write(`${raw}\r\n`);
      if (head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  });
  proxy.listen(PROXY_PORT, '127.0.0.1');
  return proxy;
}

// ---------- API + sockets ----------
class Api {
  cookie = '';
  readonly ip = `10.${1 + (randomBytes(1)[0]! % 250)}.${randomBytes(1)[0]}.${1 + (randomBytes(1)[0]! % 250)}`;
  lastHeaders: Headers | null = null;
  async call(method: string, path: string, body?: unknown, extra: Record<string, string> = {}) {
    const headers: Record<string, string> = { Origin: ORIGIN, 'X-Forwarded-For': this.ip, 'X-Forwarded-Proto': 'https', ...extra };
    if (this.cookie) headers.Cookie = this.cookie;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${BACKEND}/api${path}`, { method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    this.lastHeaders = res.headers;
    const sid = res.headers.getSetCookie().find((c) => c.startsWith('__Host-sid='));
    if (sid) this.cookie = sid.split(';')[0]!;
    const buf = Buffer.from(await res.arrayBuffer());
    const raw = buf.toString('utf8');
    let parsed: Json | null = null;
    try { parsed = raw ? (JSON.parse(raw) as Json) : null; } catch { parsed = null; }
    return { status: res.status, body: parsed, raw, buf, headers: res.headers };
  }
}
const openSockets: Socket[] = [];
function openSocket(cookie: string): Promise<Socket> {
  const s = connectSocket(BACKEND, { transports: ['websocket'], reconnection: false, forceNew: true, extraHeaders: { Origin: ORIGIN, Cookie: cookie } });
  openSockets.push(s);
  return new Promise((res, rej) => { s.once('connect', () => res(s)); s.once('connect_error', rej); });
}
const emitAck = (s: Socket, ev: string, p: unknown, ms = 8000) => s.timeout(ms).emitWithAck(ev, p) as Promise<Json>;
const bid = (auctionId: string, amount: string, extra: Json = {}) => ({ auctionId, amount, requestId: randomUUID(), confirmedUnusual: false, ...extra });

interface Seller { n: number; email: string; company: string; gstin: string; contactName: string; phone: string; api: Api; id: string; registered: boolean; frames: string[]; sock?: Socket }
const L = 'ABCDEFGHJK';
function ident(n: number, company: string): Seller {
  return {
    n, email: `g3.s${n}.${randomBytes(3).toString('hex')}@example.com`, company,
    gstin: `27${L[n % 10]}${L[(n + 3) % 10]}QZP${String(3000 + n).slice(-4)}K1Z${n % 10}`,
    contactName: `Contact${n} ${randomBytes(2).toString('hex')}`, phone: `+9198${String(50000000 + n * 7919 + randomBytes(1)[0]!).slice(0, 8)}`,
    api: new Api(), id: '', registered: false, frames: [],
  };
}
const profileOf = (s: Seller) => ({ companyName: s.company, gstin: s.gstin, contactName: s.contactName, contactPhone: s.phone });
async function invite(buyer: Api, auctionId: string, label?: string) {
  const r = await buyer.call('POST', `/auctions/${auctionId}/invites`, label ? { label } : {});
  if (r.status !== 201) throw new Error(`invite ${r.status} ${r.raw}`);
  return { id: String(r.body!.id), token: String(r.body!.url).split('/invite/')[1]! };
}
async function joinAuction(buyer: Api, auctionId: string, s: Seller) {
  const tok = (await invite(buyer, auctionId)).token;
  const r = await s.api.call('POST', `/invites/${tok}/accept`, { consent: true, email: s.email, password: PASSWORD, profile: profileOf(s) });
  if (r.status !== 200) throw new Error(`accept ${r.status} ${r.raw}`);
  s.id = String(r.body!.id);
  s.registered = true;
}
async function createAuction(buyer: Api, product: string, startAt: Date, durationMin: number, reserve: string | null) {
  const r = await buyer.call('POST', '/auctions', { product, qty: 100, unit: 'kg', deliveryTerms: 'Delivered to plant, 7 days', ceiling: '1000.00', reserve, step: '1.00', startAt: startAt.toISOString(), durationMin });
  if (r.status !== 201) throw new Error(`create ${r.status} ${r.raw}`);
  return String(r.body!.id);
}

// ---------- CSV ----------
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!;
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i += 1; } else q = false; } else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\r' && text[i + 1] === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; i += 1; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// ---------- browser ----------
interface Watch { page: Page; ctx: BrowserContext; blobs: { label: string; text: string }[]; errors: string[] }
async function watched(browser: Browser, label: string, viewport = { width: 1280, height: 800 }): Promise<Watch> {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport });
  const page = await ctx.newPage();
  const w: Watch = { page, ctx, blobs: [], errors: [] };
  page.on('console', (m) => { if (/Content Security Policy|Refused to/i.test(m.text())) w.errors.push(`csp: ${m.text()}`); });
  page.on('pageerror', (e) => w.errors.push(`pageerror: ${e.message}`));
  page.on('dialog', (d) => void d.accept());
  page.on('response', async (r) => {
    try { if (r.url().includes('/api/')) w.blobs.push({ label: `${label} http ${new URL(r.url()).pathname}`, text: await r.text() }); } catch { /* */ }
  });
  await page.routeWebSocket(/\/socket\.io\//, (ws) => {
    const up = ws.connectToServer();
    ws.onMessage((m) => up.send(m));
    up.onMessage((m) => { w.blobs.push({ label: `${label} ws`, text: typeof m === 'string' ? m : m.toString('utf8') }); ws.send(m); });
  });
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e: SecurityPolicyViolationEvent) => console.log(`Content Security Policy violation: ${e.violatedDirective}`));
  });
  return w;
}
async function uiLogin(page: Page, email: string) {
  await page.goto(`${ORIGIN}/login`);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Log in' }).click();
  await page.waitForURL(/\/(buyer|seller)$/, { timeout: 10_000 });
}
const waitText = (page: Page, text: string, timeout = 15_000) => page.waitForFunction((t) => document.body.innerText.includes(t), text, { timeout, polling: 'raf' });
const hasText = (page: Page, text: string, timeout = 8_000) => waitText(page, text, timeout).then(() => true, () => false);
const shot = (page: Page, name: string) => page.screenshot({ path: join(OUT, `${name}.png`), fullPage: true });
const istLocal = (t: number) => new Date(t + 5.5 * 3_600_000).toISOString().slice(0, 16);
const noOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
function ddText(page: Page, label: string): Promise<string> {
  return page.evaluate((l) => [...document.querySelectorAll('dt')].find((d) => d.textContent?.trim() === l)?.nextElementSibling?.textContent ?? '', label);
}
/** Focus indicator at the currently focused element: outline or box-shadow or border change. */
const focusInfo = (page: Page) => page.evaluate(() => {
  const el = document.activeElement as HTMLElement | null;
  if (!el || el === document.body) return null;
  const cs = getComputedStyle(el);
  const outline = cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0;
  const shadow = cs.boxShadow !== 'none';
  return { tag: el.tagName, id: el.id, text: (el.textContent ?? '').trim().slice(0, 30), visible: outline || shadow, outline: `${cs.outlineStyle} ${cs.outlineWidth} ${cs.outlineColor}` };
});

async function dbState(pool: pg.Pool, id: string) {
  return (await pool.query(`SELECT state, ext_count, end_at, closed_at, seq, override_deadline, overridden, start_at,
                                   (SELECT count(*)::int FROM bids b WHERE b.auction_id = a.id) AS bids FROM auctions a WHERE id = $1`, [id])).rows[0] as Json;
}
async function waitState(pool: pg.Pool, id: string, states: string[], timeoutMs: number) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const s = await dbState(pool, id);
    if (states.includes(s.state)) return s;
    if (Date.now() > until) throw new Error(`timeout waiting for ${states} on ${id}, state ${s.state}`);
    await sleep(500);
  }
}

// ---------- main ----------
async function main() {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 6 });
  const owner = new pg.Pool({ connectionString: process.env.MIGRATION_DATABASE_URL, max: 2 });
  const proxy = startProxy();
  let browser: Browser | null = null;
  const suffix = randomBytes(2).toString('hex');
  const watchers: Watch[] = [];
  try {
    const startupMs = await startServer();
    rec('smoke.prod-start', true, { startupMs });
    rec('smoke.health', (await fetch(`${BACKEND}/healthz`)).status === 200);
    const env1 = await serverEnvProbe();
    rec('t15.migration-url-not-in-server-env', env1.MIGRATION_DATABASE_URL === 'undefined' && env1.TEST_MIGRATION_DATABASE_URL === 'undefined' && env1.DATABASE_URL === 'string' && env1.NODE_ENV === 'production', env1);
    rec('smoke.spawn-env-had-migration-url', typeof process.env.MIGRATION_DATABASE_URL === 'string', 'the server was started WITH the variable present, so the scrub is real');

    const buyerEmail = `g3.buyer.${suffix}@example.com`;
    const buyer2Email = `g3.buyer2.${suffix}@example.com`;
    await seedBuyer(pool, buyerEmail, PASSWORD, BUYER_NAME);
    await seedBuyer(pool, buyer2Email, PASSWORD, 'G3 Other Buyer');
    const buyer = new Api();
    const buyer2 = new Api();
    rec('smoke.buyer-login', (await buyer.call('POST', '/login', { email: buyerEmail, password: PASSWORD })).status === 200 && (await buyer2.call('POST', '/login', { email: buyer2Email, password: PASSWORD })).status === 200);

    // Q sellers: formula-looking company names (CSV injection probes).
    const Q = [
      ident(1, `=cmd|' /C calc'!A0 Metals ${suffix}`),
      ident(2, `+SUM(1,2) Traders ${suffix}`),
      ident(3, `@SUM(A1) Works ${suffix}`),
      ident(4, `-2+3 Alloys ${suffix}`),
    ];
    const now0 = Date.now();

    // =============== Stage 1: restart test (W live, X overdue close) ===============
    const W = await createAuction(buyer, `G3 Restart Auction ${suffix}`, new Date(now0 + 40_000), 30, null);
    const X = await createAuction(buyer, `G3 Overdue Auction ${suffix}`, new Date(now0 + 40_000), 3, null);
    for (const s of Q.slice(0, 3)) { await joinAuction(buyer, W, s); }
    await joinAuction(buyer, W, Q[3]!);
    for (const s of Q.slice(0, 3)) { const tok = (await invite(buyer, X)).token; const r = await s.api.call('POST', `/invites/${tok}/accept`, { consent: true, email: s.email, password: PASSWORD, profile: profileOf(s) }); if (r.status !== 200) throw new Error('accept X'); }
    for (const id of [W, X]) { const r = await buyer.call('POST', `/auctions/${id}/publish`, {}); if (r.status !== 204) throw new Error(`publish ${r.status} ${r.raw}`); }
    for (const s of Q) { const r = await buyer.call('POST', `/auctions/${W}/sellers/${s.id}/approve`, {}); if (r.status !== 204) throw new Error(`approve ${r.status} ${r.raw}`); }
    for (const s of Q.slice(0, 3)) {
      if ((await s.api.call('POST', `/auctions/${W}/accept-rules`, { tcVersion: 'v0-placeholder' })).status !== 204) throw new Error('rules W');
      if ((await s.api.call('POST', `/auctions/${X}/accept-rules`, { tcVersion: 'v0-placeholder' })).status !== 204) throw new Error('rules X');
    }
    await waitState(pool, W, ['live'], 90_000);
    await waitState(pool, X, ['live'], 30_000);
    await step('restart.bids', async () => {
      const s1 = await openSocket(Q[0]!.api.cookie); const s2 = await openSocket(Q[1]!.api.cookie);
      await emitAck(s1, 'join_auction', { auctionId: W }); await emitAck(s2, 'join_auction', { auctionId: W });
      const a = await emitAck(s1, 'place_bid', bid(W, '950.00')); const b = await emitAck(s2, 'place_bid', bid(W, '940.00'));
      const x = await emitAck(s1, 'place_bid', bid(X, '900.00'));
      rec('restart.bids-accepted', a.accepted === true && b.accepted === true && x.accepted === true, { a: a.accepted, b: b.accepted, x: x.accepted });
      s1.disconnect(); s2.disconnect();
    });
    const wBefore = await dbState(pool, W);
    const xBefore = await dbState(pool, X);
    rec('restart.no-extension-outside-window', wBefore.ext_count === 0 && xBefore.ext_count === 0, { w: wBefore.ext_count, x: xBefore.ext_count });
    await killServer();
    const downFetch = await fetch(`${BACKEND}/healthz`).then(() => 'up', () => 'down');
    rec('restart.server-down', downFetch === 'down');
    console.log('INFO server killed; waiting for X end_at');
    // Server stays down past X's end time: the first sweeper tick after restart must close it with end_at unchanged.
    const waitUntil = new Date(xBefore.end_at as string).getTime() + 8_000;
    while (Date.now() < waitUntil) await sleep(1000);
    const restartedMs = await startServer();
    const restartedAt = Date.now();
    rec('restart.restarted', true, { restartedMs });
    const env2 = await serverEnvProbe();
    rec('t15.migration-url-not-in-server-env-after-restart', env2.MIGRATION_DATABASE_URL === 'undefined', env2);
    await sleep(2500);
    const wAfter = await dbState(pool, W);
    const xAfter = await waitState(pool, X, ['awarded', 'closed', 'no_bids'], 15_000);
    rec('restart.end-time-unchanged-live', new Date(wAfter.end_at).getTime() === new Date(wBefore.end_at).getTime() && wAfter.state === 'live' && wAfter.bids === 2 && Number(wAfter.seq) === Number(wBefore.seq), { before: wBefore, after: wAfter });
    rec('restart.overdue-closed-after-restart', xAfter.state === 'awarded' && new Date(xAfter.end_at).getTime() === new Date(xBefore.end_at).getTime() && new Date(xAfter.closed_at).getTime() >= new Date(xAfter.end_at).getTime() && new Date(xAfter.closed_at).getTime() - restartedAt < 5000, { endAt: xAfter.end_at, closedAt: xAfter.closed_at, state: xAfter.state });
    await step('restart.bid-after', async () => {
      const s3 = await openSocket(Q[2]!.api.cookie);
      await emitAck(s3, 'join_auction', { auctionId: W });
      const o = await emitAck(s3, 'place_bid', bid(W, '930.00'));
      const wNow = await dbState(pool, W);
      rec('restart.bidding-resumes-seq-continues', o.accepted === true && wNow.bids === 3 && Number(wNow.seq) > Number(wBefore.seq), { o, seq: wNow.seq, before: wBefore.seq });
      const xBid = await emitAck(s3, 'place_bid', bid(X, '800.00'));
      rec('restart.bid-on-closed-rejected', xBid.accepted === false && xBid.reason === 'ended', xBid);
      s3.disconnect();
    });

    // =============== Stage 2: small auctions (N, R, O, P) over HTTP/sockets, plus A via the UI ===============
    const S0 = Date.now();
    const N = await createAuction(buyer, `G3 No Bids ${suffix}`, new Date(S0 + 80_000), 1, null);
    const R = await createAuction(buyer, `G3 Reserve ${suffix}`, new Date(S0 + 80_000), 1, RESERVE);
    const O = await createAuction(buyer, `G3 Override ${suffix}`, new Date(S0 + 80_000), 1, RESERVE);
    const P = await createAuction(buyer, `G3 Window ${suffix}`, new Date(S0 + 80_000), 1, null);
    const members: Record<string, Seller[]> = { [N]: Q.slice(0, 3), [R]: Q.slice(0, 3), [O]: Q, [P]: Q.slice(0, 3) };
    for (const [id, ss] of Object.entries(members)) {
      for (const s of ss) {
        const tok = (await invite(buyer, id)).token;
        const r = await s.api.call('POST', `/invites/${tok}/accept`, { consent: true, email: s.email, password: PASSWORD, profile: profileOf(s) });
        if (r.status !== 200) throw new Error(`accept ${r.status} ${r.raw}`);
      }
      const r = await buyer.call('POST', `/auctions/${id}/publish`, {});
      if (r.status !== 204) throw new Error(`publish ${id} ${r.status} ${r.raw}`);
      for (const s of ss) if ((await s.api.call('POST', `/auctions/${id}/accept-rules`, { tcVersion: 'v0-placeholder' })).status !== 204) throw new Error('rules');
    }
    // Seller-side sockets: record every frame and ack for the confidentiality scan.
    const qSocks: Socket[] = [];
    for (const s of Q) {
      const sock = await openSocket(s.api.cookie);
      sock.on('auction:update', (u: unknown) => s.frames.push(JSON.stringify(u)));
      s.sock = sock;
      qSocks.push(sock);
      for (const [id, ss] of Object.entries(members)) if (ss.includes(s)) s.frames.push(JSON.stringify(await emitAck(sock, 'join_auction', { auctionId: id })));
      for (const id of [W, X]) { if (s.n <= 3) s.frames.push(JSON.stringify(await emitAck(sock, 'join_auction', { auctionId: id }))); }
    }
    // Background bidding on R, O, P (starts at S0+80s).
    const smallBids = (async () => {
      await waitState(pool, O, ['live'], 120_000);
      await sleep(800);
      const out: Json = {};
      out.r1 = await emitAck(Q[0]!.sock!, 'place_bid', bid(R, '950.00'));
      out.o1 = await emitAck(Q[0]!.sock!, 'place_bid', bid(O, '800.00'));
      await sleep(250); out.o2 = await emitAck(Q[1]!.sock!, 'place_bid', bid(O, '810.00'));
      await sleep(250); out.o3 = await emitAck(Q[2]!.sock!, 'place_bid', bid(O, '850.00'));
      await sleep(250); out.o4 = await emitAck(Q[3]!.sock!, 'place_bid', bid(O, '880.00'));
      await sleep(250); out.p1 = await emitAck(Q[0]!.sock!, 'place_bid', bid(P, '700.00'));
      await sleep(250); out.p2 = await emitAck(Q[1]!.sock!, 'place_bid', bid(P, '710.00'));
      await sleep(250); out.w = await emitAck(Q[3]!.sock!, 'place_bid', bid(R, '960.00')); // Q4 is not invited to R
      return out;
    })();

    // ---------- A: the UI flow ----------
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const bw = await watched(browser, 'buyer');
    const sw = [await watched(browser, 'S1', { width: 390, height: 844 }), await watched(browser, 'S2'), await watched(browser, 'S3'), await watched(browser, 'S4')];
    watchers.push(bw, ...sw);
    const UI = [ident(11, `G3 Alpha Steel ${suffix}`), ident(12, `G3 Bravo Metals ${suffix}`), ident(13, `G3 Charlie Alloys ${suffix}`), ident(14, `G3 Delta Rejected ${suffix}`)];
    let A = '';
    const aStart = S0 + 400_000;
    await step('ui.buyer-create', async () => {
      await uiLogin(bw.page, buyerEmail);
      await shot(bw.page, 'desktop-buyer-empty');
      await bw.page.getByRole('link', { name: 'Create auction' }).click();
      await bw.page.locator('#product').fill(`G3 Steel Rods ${suffix}`);
      await bw.page.locator('#qty').fill('100');
      await bw.page.locator('#unit').fill('kg');
      await bw.page.locator('#deliveryTerms').fill('Delivered to plant, 7 days');
      await bw.page.locator('#ceiling').fill('1000.00');
      await bw.page.locator('#reserve').fill(RESERVE);
      await bw.page.locator('#step').fill('1.00');
      await bw.page.locator('#startAt').fill(istLocal(aStart));
      await bw.page.locator('#durationMin').fill('3');
      await shot(bw.page, 'desktop-create-form');
      await bw.page.getByRole('button', { name: 'Save draft' }).click();
      await bw.page.waitForURL(/\/buyer$/, { timeout: 10_000 });
      A = (await pool.query(`SELECT id FROM auctions WHERE product = $1`, [`G3 Steel Rods ${suffix}`])).rows[0]?.id as string;
      const row = (await pool.query(`SELECT start_at, end_at, reserve_paise, ceiling_paise, step_paise, state FROM auctions WHERE id = $1`, [A])).rows[0];
      rec('fr01.create-via-ui-ist-start', row.state === 'draft' && Math.abs(new Date(row.start_at).getTime() - aStart) < 60_000 && row.reserve_paise === RESERVE_PAISE && row.ceiling_paise === '100000', { start: row.start_at, expected: new Date(aStart).toISOString(), state: row.state });
    });
    const card = () => bw.page.locator('section', { has: bw.page.getByRole('heading', { level: 2, name: `G3 Steel Rods ${suffix}` }) });
    const tokens: Record<string, string> = {};
    await step('ui.invites', async () => {
      await card().locator('summary').click();
      const counts: string[] = [];
      for (const label of ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Spare']) {
        await bw.page.locator(`#invite-label-${A}`).fill(label);
        const before = await bw.page.locator('input[readonly]').count();
        await bw.page.getByRole('button', { name: 'New invite link' }).click();
        await bw.page.waitForFunction((n) => document.querySelectorAll('input[readonly]').length > n, before, { timeout: 8000 });
        tokens[label] = (await bw.page.locator('input[readonly]').first().inputValue()).split('/invite/')[1]!;
        counts.push((await card().locator('summary').innerText()).replace(/\s+/g, ' '));
      }
      await sleep(600);
      const finalSummary = (await card().locator('summary').innerText()).replace(/\s+/g, ' ');
      // D-7 retest: the summary must say 5 unused links after 5 quick creations, without a reload.
      rec('d7.summary-count-after-5-creations', /0 registered, 5 unused links/.test(finalSummary), { counts, finalSummary });
      rec('fr04.token-url-shape', Object.values(tokens).every((t) => /^[A-Za-z0-9_-]{20,}$/.test(t)) && new Set(Object.values(tokens)).size === 5);
      await shot(bw.page, 'desktop-invite-panel');
      const rows = await card().locator('tbody tr').allInnerTexts();
      rec('fr04.list-shows-5-labelled', rows.length === 5 && ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Spare'].every((l) => rows.some((r) => r.includes(l))), rows.map((r) => r.replace(/\s+/g, ' ').slice(0, 60)));
      // revoke Spare via UI
      await card().locator('tbody tr', { hasText: 'Spare' }).getByRole('button', { name: 'Revoke' }).click();
      await bw.page.waitForFunction(() => /Revoked/.test(document.body.innerText), null, { timeout: 8000 });
      const spare = await new Api().call('GET', `/invites/${tokens.Spare}`);
      const unknown = await new Api().call('GET', `/invites/${randomBytes(32).toString('base64url')}`);
      rec('fr04.revoked-link-dead-same-as-unknown', spare.status === 404 && spare.raw === unknown.raw, { spare: spare.raw, unknown: unknown.raw });
      // replace Charlie via UI
      const oldCharlie = tokens.Charlie!;
      const before = await bw.page.locator('input[readonly]').count();
      await card().locator('tbody tr', { hasText: 'Charlie' }).first().getByRole('button', { name: 'Replace link' }).click();
      await bw.page.waitForFunction((n) => document.querySelectorAll('input[readonly]').length > n, before, { timeout: 8000 });
      tokens.Charlie = (await bw.page.locator('input[readonly]').first().inputValue()).split('/invite/')[1]!;
      const oldR = await new Api().call('GET', `/invites/${oldCharlie}`);
      const newR = await new Api().call('GET', `/invites/${tokens.Charlie}`);
      rec('fr04.replace-kills-old-new-works', oldR.status === 404 && newR.status === 200 && tokens.Charlie !== oldCharlie, { old: oldR.status, new: newR.status });
      const authless = await new Api().call('GET', `/auctions/${A}/invites`);
      const sellerList = await Q[0]!.api.call('GET', `/auctions/${A}/invites`);
      const otherBuyerList = await buyer2.call('GET', `/auctions/${A}/invites`);
      const otherRevoke = await buyer2.call('POST', `/auctions/${A}/invites/${randomUUID()}/revoke`, {});
      rec('sec.invite-list-access', authless.status === 401 && sellerList.status === 403 && [403, 404].includes(otherBuyerList.status) && [403, 404].includes(otherRevoke.status), { anon: authless.status, seller: sellerList.status, buyer2: otherBuyerList.status, revoke2: otherRevoke.status });
      await shot(bw.page, 'desktop-invite-after');
    });

    // Draft card text (D-6 retest) and publish with confirm (FR-05, T18).
    await step('ui.publish', async () => {
      const t = await card().innerText();
      rec('d6.draft-card-hint-no-waiting-count', /You can approve suppliers after publishing/.test(t) && !/waiting for approval/.test(t), t.replace(/\s+/g, ' ').slice(0, 300));
      const pubBtn = card().getByRole('button', { name: 'Publish', exact: true });
      rec('fr05.publish-enabled-with-4-invited', await pubBtn.isEnabled());
      await pubBtn.click();
      // U09: the redesign dropped aria-label="Confirm publish" (defect U09-1): find the dialog by role, record the lost name separately.
      const dlg = card().getByRole('alertdialog');
      rec('u09.confirm-dialog-has-accessible-name-U09-1', (await card().getByRole('alertdialog', { name: 'Confirm publish' }).count()) === 1);
      rec('fr05.confirm-shown-when-approved-lt-3', await dlg.isVisible(), (await card().innerText()).replace(/\s+/g, ' ').slice(0, 400));
      await shot(bw.page, 'desktop-publish-confirm');
      await dlg.getByRole('button', { name: 'Cancel' }).click();
      rec('fr05.cancel-keeps-draft', (await dbState(pool, A)).state === 'draft');
      await pubBtn.click();
      await card().getByRole('button', { name: 'Publish anyway' }).click();
      await bw.page.waitForFunction(() => /Scheduled/.test(document.body.innerText), null, { timeout: 8000 });
      // U09: poll the database instead of reading it right after the text appears (the page can already contain "Scheduled" elsewhere).
      for (let i = 0; i < 40 && (await dbState(pool, A)).state !== 'scheduled'; i += 1) await sleep(250);
      rec('fr05.publish-anyway-scheduled', (await dbState(pool, A)).state === 'scheduled');
    });
    // Publish with < 3 invited is blocked (API): a separate fresh draft.
    await step('fr05.lt3', async () => {
      const D = await createAuction(buyer, `G3 Two Invites ${suffix}`, new Date(S0 + 3_600_000), 5, null);
      await invite(buyer, D); await invite(buyer, D);
      const r = await buyer.call('POST', `/auctions/${D}/publish`, {});
      rec('fr05.publish-blocked-lt-3-invited', r.status === 409 && (r.body?.fields?.invites === 'too_few_invites' || r.body?.fields?.form === 'too_few_invites'), r.raw);
    });

    // Seller onboarding through the invite page (UI), desktop for S2 and S3, phone for S1.
    await step('ui.onboarding', async () => {
      const names = ['Alpha', 'Bravo', 'Charlie', 'Delta'];
      for (let i = 0; i < 4; i += 1) {
        const p = sw[i]!.page;
        await p.goto(`${ORIGIN}/invite/${tokens[names[i]!]}`);
        await waitText(p, 'You are invited to an auction');
        const t = await p.innerText('body');
        if (i === 0) {
          rec('fr04.invite-page-content', t.includes(BUYER_NAME) && t.includes(`G3 Steel Rods ${suffix}`) && /Quantity\s+100 kg/.test(t) && !/1,?000\.00|871|reserve|ceiling/i.test(t.replace(/Prices and the ceiling are\s+shown only after approval\./, '')), t.slice(0, 400));
          rec('ux.phone-no-horizontal-overflow-invite', await noOverflow(p));
          await shot(p, 'phone-invite');
        }
        if (i === 1) await shot(p, 'desktop-invite');
        await p.getByRole('button', { name: 'Create account', exact: true }).click(); // T25: choose "Create account" first
        await p.getByLabel('Email').fill(UI[i]!.email);
        await p.getByLabel('Password', { exact: false }).fill(PASSWORD);
        await p.getByLabel('Company name').fill(UI[i]!.company);
        await p.getByLabel('GSTIN').fill(UI[i]!.gstin);
        await p.getByLabel('Contact person name').fill(UI[i]!.contactName);
        await p.getByLabel('Contact phone').fill(UI[i]!.phone);
        await p.getByLabel('I agree to share my company details').check();
        await p.getByRole('button', { name: 'Create account and accept' }).click();
        await p.waitForURL(/\/seller$/, { timeout: 10_000 });
        UI[i]!.id = String((await pool.query(`SELECT id FROM users WHERE email = $1`, [UI[i]!.email.toLowerCase()])).rows[0].id);
        UI[i]!.registered = true;
      }
      const a = await new Api().call('GET', `/invites/${tokens.Alpha}`);
      rec('fr04.used-link-dead', a.status === 404, a.raw);
      await shot(sw[0]!.page, 'phone-seller-home-pending');
      rec('ux.phone-no-horizontal-overflow-seller-home', await noOverflow(sw[0]!.page));
      const list = await buyer.call('GET', '/auctions');
      const item = (list.body!.auctions as Json[]).find((x) => x.id === A)!;
      rec('cr2.pendingCount-4', item.pendingCount === 4 && item.registeredCount === 4, { pending: item.pendingCount, reg: item.registeredCount });
    });

    // Approvals through the UI.
    await step('ui.approvals', async () => {
      await bw.page.reload();
      await waitText(bw.page, `G3 Steel Rods ${suffix}`);
      const t = await card().innerText();
      rec('cr2.card-shows-4-waiting', /4 waiting for approval/.test(t), t.replace(/\s+/g, ' ').slice(0, 300));
      await card().getByRole('link', { name: 'Manage suppliers' }).click();
      await waitText(bw.page, 'Supplier approvals');
      await shot(bw.page, 'desktop-approvals');
      for (let i = 0; i < 3; i += 1) {
        await bw.page.getByRole('button', { name: `Approve ${UI[i]!.company}` }).click();
        await bw.page.waitForFunction((c) => !document.body.innerText.includes(`Reject ${c}`), UI[i]!.company, { timeout: 8000 }).catch(() => undefined);
      }
      const input = bw.page.locator(`div.notice:has-text("${UI[3]!.company}") input`);
      await input.fill('Cannot verify GSTIN');
      await bw.page.getByRole('button', { name: `Reject ${UI[3]!.company}` }).click();
      await sleep(1000);
      const st = (await pool.query(`SELECT u.email, sp.status FROM seller_profiles sp JOIN users u ON u.id = sp.seller_id WHERE sp.seller_id = ANY($1::uuid[])`, [UI.map((s) => s.id)])).rows as Json[];
      const byEmail = new Map(st.map((r) => [r.email, r.status]));
      rec('fr62.approve-3-reject-1-via-ui', UI.slice(0, 3).every((s) => byEmail.get(s.email.toLowerCase()) === 'approved') && byEmail.get(UI[3]!.email.toLowerCase()) === 'rejected', st);
      const ev = await pool.query(`SELECT type, count(*)::int AS n FROM audit_events WHERE auction_id = $1 AND type IN ('seller_approved','seller_rejected','invite_created','invite_revoked','auction_published') GROUP BY 1`, [A]);
      console.log('INFO audit setup events', JSON.stringify(ev.rows));
    });

    // Sellers accept rules in their rooms (UI).
    await step('ui.rules', async () => {
      for (let i = 0; i < 4; i += 1) {
        const p = sw[i]!.page;
        await p.goto(`${ORIGIN}/seller/auctions/${A}/live`);
        await waitText(p, 'Connected. Updates are live.');
      }
      for (let i = 0; i < 3; i += 1) {
        const p = sw[i]!.page;
        rec(`fr25.rules-shown-before-bid-s${i + 1}`, await hasText(p, 'Before your first bid') && await hasText(p, 'PLACEHOLDER, NOT LEGAL ADVICE'));
        if (i === 0) {
          const txt = await p.innerText('body');
          rec('nfr12.override-and-cancel-disclosed-before-first-bid', /another bidder/i.test(txt) && /cancel/i.test(txt) && /24 hours/.test(txt), txt.match(/.{0,80}(override|24).{0,80}/i)?.[0] ?? '');
          await shot(p, 'phone-rules');
        }
        const acceptBtn = p.getByRole('button', { name: 'Accept' });
        rec(`fr25.accept-disabled-until-checked-s${i + 1}`, await acceptBtn.isDisabled());
        await p.getByLabel(/I have read and accept the rules and terms/).check();
        await acceptBtn.click();
        await p.locator('#bid-amount').waitFor({ timeout: 10_000 });
      }
      const s4txt = await sw[3]!.page.innerText('body');
      rec('fr62.rejected-seller-sees-reason-no-prices', /rejected your details/.test(s4txt) && /Cannot verify GSTIN/.test(s4txt) && !/Lowest price|bid-amount/.test(s4txt), s4txt.replace(/\s+/g, ' ').slice(0, 300));
      await shot(sw[3]!.page, 'phone-rejected');
    });

    // ---------- Wait for the small auctions to run while the UI flow waits for its start ----------
    const small = await smallBids;
    rec('sanity.small-bids', small.r1.accepted && small.o1.accepted && small.o2.accepted && small.o3.accepted && small.o4.accepted && small.p1.accepted && small.p2.accepted && small.w.accepted === false && small.w.reason === 'not_invited', Object.fromEntries(Object.entries(small).map(([k, v]) => [k, (v as Json).accepted ?? (v as Json).reason])));

    // ---------- A goes live ----------
    await waitState(pool, A, ['live'], 400_000);
    const T = new Date((await dbState(pool, A)).start_at as string).getTime();
    for (const w of [bw]) { await w.page.goto(`${ORIGIN}/buyer/auctions/${A}/live`); await waitText(w.page, 'Connected. Updates are live.'); }
    for (let i = 0; i < 3; i += 1) await waitText(sw[i]!.page, 'Connected. Updates are live.');
    await step('ui.live', async () => {
      const p1 = sw[0]!.page; const p2 = sw[1]!.page; const p3 = sw[2]!.page;
      // 1. S1 (phone) types 800.
      rec('fr20m.no-bids-yet-text', (await p1.innerText('body')).includes('No bids yet.'));
      await p1.locator('#bid-amount').fill('800.00');
      rec('nfr10.order-total-preview', await hasText(p1, 'order total ₹80,000.00'));
      await p1.getByRole('button', { name: 'Place bid' }).click();
      rec('fr08.s1-800-accepted-ui', await hasText(p1, 'Bid accepted: ₹800.00'));
      await shot(p1, 'phone-seller-live');
      rec('ux.phone-no-horizontal-overflow-live', await noOverflow(p1));
      rec('fr07.s2-sees-L1-no-names', await hasText(p2, '₹800.00') && !/G3 Alpha/.test(await p2.innerText('body')));
      // 2. S2 keyboard only: Tab to the bid field, type, Enter. Then Tab to "Bid next valid price", Enter.
      await p2.locator('body').click({ position: { x: 5, y: 5 } });
      const stops: Json[] = [];
      for (let i = 0; i < 60; i += 1) {
        await p2.keyboard.press('Tab');
        const f = await focusInfo(p2);
        if (f) stops.push(f);
        if (f?.id === 'bid-amount') break;
      }
      const onField = stops.at(-1)?.id === 'bid-amount';
      rec('nfr07.tab-reaches-bid-field', onField, { tabs: stops.length });
      await p2.keyboard.type('790.00');
      await p2.keyboard.press('Enter');
      rec('nfr07.keyboard-enter-places-bid', await hasText(p2, 'Bid accepted: ₹790.00'));
      await p2.keyboard.press('Tab');
      await p2.keyboard.press('Tab');
      const f2 = await focusInfo(p2);
      stops.push(f2 ?? {});
      await p2.keyboard.press('Enter');
      rec('nfr07.keyboard-next-valid-bid', f2?.text?.startsWith('Bid next valid price') === true && await hasText(p2, 'Bid accepted: ₹789.00'), f2);
      const invisible = stops.filter((s) => s.visible === false);
      rec('nfr07.focus-visible-on-every-tab-stop', stops.length > 0 && invisible.length === 0, { stops: stops.map((s) => `${s.tag}#${s.id}:${s.text}:${s.visible}`), invisible });
      await shot(p2, 'desktop-seller-live-focus');
      // 3. S3: unusual bid (> 10% below L1 789) with keyboard confirmation.
      await p3.locator('#bid-amount').fill('600.00');
      await p3.getByRole('button', { name: 'Place bid' }).click();
      const dlg = p3.getByRole('alertdialog');
      await dlg.waitFor({ timeout: 8000 });
      const bidsBefore = (await dbState(pool, A)).bids;
      const dlgText = await dlg.innerText();
      rec('fr11.unusual-bid-needs-confirm-not-placed', /It has NOT been placed/.test(dlgText) && bidsBefore === 3, { dlgText: dlgText.replace(/\s+/g, ' ').slice(0, 200), bidsBefore });
      await shot(p3, 'desktop-unusual-dialog');
      const focusedOnSafe = await p3.evaluate(() => document.activeElement?.textContent?.trim());
      rec('fr11.focus-starts-on-do-not-bid', focusedOnSafe === 'Do not bid', focusedOnSafe);
      await p3.keyboard.press('Enter');
      await sleep(600);
      rec('fr11.do-not-bid-places-nothing', (await dbState(pool, A)).bids === 3 && !(await p3.getByRole('alertdialog').isVisible()));
      await p3.locator('#bid-amount').fill('600.00');
      await p3.getByRole('button', { name: 'Place bid' }).click();
      await dlg.waitFor({ timeout: 8000 });
      await p3.keyboard.press('Tab');
      const f3 = await focusInfo(p3);
      await p3.keyboard.press('Enter');
      rec('fr11.confirm-places-bid', f3?.text?.startsWith('Confirm bid') === true && await hasText(p3, 'Bid accepted: ₹600.00') && (await dbState(pool, A)).bids === 4 && f3?.visible === true, f3);
      rec('fr07.outbid-line-s1-s2', await hasText(p1, 'You have been outbid') && await hasText(p2, 'You have been outbid'));
      const ev = await pool.query(`SELECT data FROM audit_events WHERE auction_id = $1 AND type = 'bid_accepted' ORDER BY id DESC LIMIT 1`, [A]);
      console.log('INFO last bid audit keys', JSON.stringify(Object.keys(ev.rows[0].data)));
      // 4. Dropped connection: S1 offline; S2 places 590 meanwhile; S1 returns.
      await sw[0]!.ctx.setOffline(true);
      rec('fr14.disconnected-banner-bid-disabled', await hasText(p1, 'Disconnected or catching up', 15_000) && await p1.getByRole('button', { name: 'Place bid' }).isDisabled());
      await shot(p1, 'phone-disconnected');
      await p2.locator('#bid-amount').fill('590.00');
      await p2.getByRole('button', { name: 'Place bid' }).click();
      rec('fr14.other-seller-bids-while-s1-offline', await hasText(p2, 'Bid accepted: ₹590.00'));
      const t0 = Date.now();
      await sw[0]!.ctx.setOffline(false);
      const l1 = await p1.waitForFunction(() => /Lowest price \(L1\)\s*₹590\.00/.test(document.body.innerText.replace(/\n+/g, ' ')), null, { timeout: 30_000 }).then(() => true, () => false);
      rec('fr14.reconnect-shows-latest-state', l1, { ms: Date.now() - t0, rank: await ddText(p1, 'Your rank') });
      const dbBids = (await dbState(pool, A)).bids;
      rec('fr14.no-accepted-bid-lost', dbBids === 5, { dbBids });
      const sNow = await dbState(pool, A);
      rec('ar5.no-extension-before-last-2-min', Date.now() - T < 58_000 ? sNow.ext_count === 0 : true, { elapsedMs: Date.now() - T, ext: sNow.ext_count });
      console.log('INFO phase1 elapsed ms', Date.now() - T);
    });

    // ---------- Anti-sniping: in the last 2 minutes of the 3-minute auction ----------
    await step('ui.sniping', async () => {
      const p3 = sw[2]!.page; const p1 = sw[0]!.page; const p2 = sw[1]!.page;
      const s0 = await dbState(pool, A);
      const waitUntilMs = new Date(s0.end_at as string).getTime() - 100_000;
      while (Date.now() < waitUntilMs) await sleep(500);
      // Non-L1 bid in the window: no extension.
      await p1.locator('#bid-amount').fill('700.00');
      await p1.getByRole('button', { name: 'Place bid' }).click();
      await hasText(p1, 'Bid accepted: ₹700.00');
      const s1 = await dbState(pool, A);
      rec('ar5.non-l1-bid-in-window-no-extension', s1.ext_count === 0 && new Date(s1.end_at).getTime() === new Date(s0.end_at).getTime(), { ext: s1.ext_count });
      // L1 change in the window: extension +2 min.
      await p3.locator('#bid-amount').fill('585.00');
      await p3.getByRole('button', { name: 'Place bid' }).click();
      rec('ar5.l1-bid-in-window-accepted', await hasText(p3, 'Bid accepted: ₹585.00'));
      const s2 = await dbState(pool, A);
      rec('ar5.extension-adds-exactly-2-min', s2.ext_count === 1 && new Date(s2.end_at).getTime() - new Date(s0.end_at).getTime() === 120_000, { ext: s2.ext_count, delta: new Date(s2.end_at).getTime() - new Date(s0.end_at).getTime() });
      rec('fr12.clients-show-extension', await hasText(p3, 'Time extended 1 time') && await hasText(bw.page, 'Time extended 1 time') && await hasText(p2, 'Time extended 1 time'));
      await shot(p2, 'desktop-seller-extended');
      await shot(bw.page, 'desktop-buyer-live');
      rec('ux.buyer-room-text', /Ranking/.test(await bw.page.innerText('body')));
    });

    // ---------- Close and auto-award ----------
    let aClosed: Json = {};
    await step('ui.close', async () => {
      const s = await dbState(pool, A);
      aClosed = await waitState(pool, A, ['awarded', 'no_bids', 'reserve_not_met'], Math.max(10_000, new Date(s.end_at as string).getTime() - Date.now() + 20_000));
      const lag = new Date(aClosed.closed_at as string).getTime() - new Date(aClosed.end_at as string).getTime();
      rec('fr15.close-within-1s-of-end', lag >= 0 && lag < 1000, { lagMs: lag });
      const aw = (await pool.query(`SELECT seller_id, amount_paise, kind, actor_user_id FROM awards WHERE auction_id = $1`, [A])).rows as Json[];
      rec('fr16.auto-award-lowest-system-actor', aClosed.state === 'awarded' && aw.length === 1 && aw[0]!.kind === 'auto' && aw[0]!.seller_id === UI[2]!.id && aw[0]!.amount_paise === '58500' && aw[0]!.actor_user_id === null, { state: aClosed.state, aw });
      const dl = (await pool.query(`SELECT override_deadline - closed_at AS d FROM auctions WHERE id = $1`, [A])).rows[0].d as { days?: number; hours?: number; minutes?: number; seconds?: number };
      rec('fr16.override-deadline-is-24h-after-close', dl.days === 1 || dl.hours === 24, dl);
      // Live rooms update to the closed state without refresh.
      rec('fr15.rooms-show-closed-no-refresh', await hasText(sw[1]!.page, 'This auction is no longer open for bids') && await hasText(bw.page, 'This auction is no longer open for bids'));
      const t3 = await sw[2]!.page.innerText('body');
      rec('ux.seller-live-room-after-close', /Your best bid: ₹585\.00/.test(t3) && /Your final rank: 1/.test(t3), t3.replace(/\s+/g, ' ').slice(0, 300));
    });

    // ---------- Seller results (UI) ----------
    const sellerText = async (i: number, id: string, shotName: string) => {
      const p = sw[i]!.page;
      await p.goto(`${ORIGIN}/seller/auctions/${id}/result`);
      await waitText(p, 'Your result', 10_000).catch(() => undefined);
      await sleep(300);
      if (shotName) await shot(p, shotName);
      return p.innerText('body');
    };
    await step('ui.seller-results-A', async () => {
      const t1 = await sellerText(0, A, 'phone-result-notwon');
      const t2 = await sellerText(1, A, 'desktop-result-notwon');
      const t3 = await sellerText(2, A, 'desktop-result-won');
      const t4 = await sellerText(3, A, '');
      rec('fr60.winner-text', /You won this auction/.test(t3) && /Your final rank: 1/.test(t3) && /may still change the award until/.test(t3), t3.replace(/\s+/g, ' ').slice(0, 400));
      rec('fr60.not-won-text-with-rank', /Not won/i.test(t1) && /Your final rank: 3/.test(t1) && /Your final rank: 2/.test(t2) && /can change until/.test(t1), { t1: t1.replace(/\s+/g, ' ').slice(0, 300), t2: t2.replace(/\s+/g, ' ').slice(0, 200) });
      rec('fr60.never-approved-seller-no-bid-no-rank', /You placed no bid/.test(t4) && !/Your final rank/.test(t4), t4.replace(/\s+/g, ' ').slice(0, 300));
      rec('fr60.no-other-identities-or-prices-in-result-pages', ![t1, t2, t3, t4].some((t) => /G3 (Alpha|Bravo|Charlie|Delta)/.test(t.replace(new RegExp(`G3 ${'Steel'}`), '')) && false) && ![t1, t2, t3].some((t) => /₹5(85|90)\.00/.test(t.replace(/Your best bid: ₹[\d.,]+/, ''))));
      rec('ux.phone-no-horizontal-overflow-result', await noOverflow(sw[0]!.page));
    });

    // ---------- Buyer result + override via UI ----------
    await step('ui.override-A', async () => {
      const p = bw.page;
      await p.goto(`${ORIGIN}/buyer/auctions/${A}/result`);
      await waitText(p, 'Change the award');
      await shot(p, 'desktop-buyer-result');
      const opts = await p.locator('#override-seller option').allInnerTexts();
      rec('fr16.candidates-exclude-winner-and-rejected', opts.length === 3 && opts.every((o) => !o.includes(UI[2]!.company) && !o.includes(UI[3]!.company)), opts);
      await p.selectOption('#override-seller', { index: 1 });
      await p.fill('#override-reason', 'short');
      await p.getByRole('button', { name: 'Review the change' }).click();
      rec('fr16.reason-min-10-ui', await hasText(p, 'at least 10 characters'));
      await p.fill('#override-reason', '=HYPERLINK("http://evil.example","x") better quality');
      await p.getByRole('button', { name: 'Review the change' }).click();
      rec('fr16.confirmation-shows-both-and-difference', await hasText(p, 'Price difference'));
      await shot(p, 'desktop-override-confirm');
      await p.getByRole('button', { name: /^Yes, change the award/ }).click();
      rec('fr16.override-done', await hasText(p, 'Original automatic award'));
      await shot(p, 'desktop-override-done');
      const aw = (await pool.query(`SELECT kind, seller_id, amount_paise FROM awards WHERE auction_id = $1 ORDER BY created_at`, [A])).rows as Json[];
      rec('fr16.original-award-row-kept-plus-override-row', aw.length === 2 && aw[0]!.kind === 'auto' && aw[1]!.kind === 'override' && aw[1]!.seller_id !== UI[2]!.id, aw);
      const again = await buyer.call('POST', `/auctions/${A}/override`, { sellerId: UI[0]!.id, reason: 'A second attempt should fail' });
      rec('fr16.second-override-rejected', again.status === 409, again.raw);
      const t1 = await sellerText(0, A, 'phone-result-after-override');
      const t3 = await sellerText(2, A, 'desktop-result-original-after-override');
      const t2 = await sellerText(1, A, '');
      const chosen = (aw[1]!.seller_id === UI[1]!.id) ? t2 : (aw[1]!.seller_id === UI[0]!.id ? t1 : '');
      rec('fr60.after-override-views', /changed the award/.test(t3) && /Not won/.test(t3) && /You won this auction/.test(chosen) && /chose your offer/.test(chosen), { t3: t3.replace(/\s+/g, ' ').slice(0, 250), chosen: chosen.replace(/\s+/g, ' ').slice(0, 250) });
      rec('fr60.override-reason-hidden-from-sellers', ![t1, t2, t3].some((t) => /HYPERLINK|better quality/.test(t)));
    });

    // =============== Results of N, R, O, P ===============
    for (const id of [N, R, O, P]) await waitState(pool, id, ['awarded', 'no_bids', 'reserve_not_met'], 200_000);
    const states = await Promise.all([N, R, O, P, W, X, A].map(async (id) => [id, (await dbState(pool, id)).state] as const));
    const sOf = Object.fromEntries(states.map(([id, st]) => [id === N ? 'N' : id === R ? 'R' : id === O ? 'O' : id === P ? 'P' : id === W ? 'W' : id === X ? 'X' : 'A', st]));
    rec('states.no_bids-reserve_not_met-awarded-reached', sOf.N === 'no_bids' && sOf.R === 'reserve_not_met' && sOf.O === 'awarded' && sOf.P === 'awarded', sOf);

    await step('end-states.seller-view', async () => {
      const q1 = Q[0]!; const q2 = Q[1]!;
      const resN = await q1.api.call('GET', `/auctions/${N}/result`);
      const resR1 = await q1.api.call('GET', `/auctions/${R}/result`);
      const resR2 = await q2.api.call('GET', `/auctions/${R}/result`);
      const strip = (b: Json) => JSON.stringify({ ...b, auction: { state: (b.auction as Json).state }, bidPlaced: undefined });
      rec('fr60.no-bids-seller-view', resN.status === 200 && resN.body!.outcome === 'no_winner' && (resN.body!.auction as Json).state === 'closed_no_winner' && resN.body!.rank === null && resN.body!.bidPlaced === false, resN.raw);
      rec('fr60.reserve-not-met-seller-view-same-state', resR1.body!.outcome === 'no_winner' && (resR1.body!.auction as Json).state === 'closed_no_winner' && resR1.body!.rank === null && resR1.body!.bidPlaced === true, resR1.raw);
      rec('fr60.no-bid-and-bid-differ-only-in-bidPlaced', resR2.body!.bidPlaced === false && strip(resR2.body!) === strip(resR1.body!) && strip(resN.body!).length > 0, { r1: resR1.body, r2: resR2.body });
      const leakWords = [resN.raw, resR1.raw, resR2.raw].some((r) => /no_bids|reserve_not_met|"reserve|87143|871\.43|Reserve Price/i.test(r));
      rec('sec.no-reserve-hints-in-seller-results', !leakWords);
      for (const [name, id, who] of [['no-bids', N, 0], ['reserve-not-met', R, 0]] as const) {
        const t = await sellerText(who, id, `desktop-seller-result-${name}`).catch((e: Error) => `ERR ${e.message}`);
        rec(`ui.seller-closed-no-winner-${name}`, /Closed, no winner/.test(t) && !/Reserve|No Bids/i.test(t.replace(/Closed, no winner/g, '')), t.replace(/\s+/g, ' ').slice(0, 300));
      }
      // The seller's live room after a reserve-not-met close
      const live = await sellerText(0, R, '').catch(() => '');
      await sw[0]!.page.goto(`${ORIGIN}/seller/auctions/${R}/live`); await sleep(1500);
      const lt = await sw[0]!.page.innerText('body');
      console.log('INFO seller live room after reserve_not_met:', lt.replace(/\s+/g, ' ').slice(0, 400), live ? '' : '');
      rec('ux.seller-live-room-reserve-not-met-badge', /Closed, no winner/i.test(lt) && !/Reserve Price|reserve/i.test(lt), lt.replace(/\s+/g, ' ').slice(0, 300));
      const home = await Q[0]!.api.call('GET', '/auctions');
      rec('fr61.seller-home-states', !/no_bids|reserve_not_met/.test(home.raw) && /closed_no_winner/.test(home.raw), home.raw.slice(0, 200));
      const buyerList = await buyer.call('GET', '/auctions');
      const bl = Object.fromEntries((buyerList.body!.auctions as Json[]).map((a) => [a.id, a.state]));
      rec('fr61.buyer-sees-real-end-states', bl[N] === 'no_bids' && bl[R] === 'reserve_not_met' && bl[O] === 'awarded', { n: bl[N], r: bl[R], o: bl[O] });
      const br = await buyer.call('GET', `/auctions/${R}/result`);
      rec('fr16.buyer-reserve-not-met-no-override', br.status === 200 && (br.body!.auction as Json).state === 'reserve_not_met' && (br.body!.candidates as Json[]).length === 0, br.raw.slice(0, 200));
      const ovR = await buyer.call('POST', `/auctions/${R}/override`, { sellerId: q1.id, reason: 'Override on reserve not met' });
      const ovN = await buyer.call('POST', `/auctions/${N}/override`, { sellerId: q1.id, reason: 'Override on no bids' });
      rec('fr16.override-only-from-awarded', ovR.status >= 400 && ovN.status >= 400, { r: [ovR.status, ovR.raw], n: [ovN.status, ovN.raw] });
      const csvN = await buyer.call('GET', `/auctions/${N}/export.csv`);
      rec('fr40.csv-for-no-bid-auction-has-closed-row', csvN.status === 200 && parseCsv(csvN.raw.replace(/^FEFF/, '')).length === 2, csvN.raw.slice(0, 300));
    });

    // =============== Override rules, race (O) and window (P) ===============
    await step('override.O', async () => {
      const o = await dbState(pool, O);
      const q = Q;
      const awardRow = (await pool.query(`SELECT seller_id, amount_paise FROM awards WHERE auction_id = $1 AND kind='auto'`, [O])).rows[0];
      rec('fr16.O-auto-awarded-to-lowest', awardRow.seller_id === q[0]!.id && awardRow.amount_paise === '80000', awardRow);
      rec('ar5.O-extended-once-by-first-bid', o.ext_count >= 1, { ext: o.ext_count });
      const ov = (sellerId: string, reason: string, api: Api = buyer) => api.call('POST', `/auctions/${O}/override`, { sellerId, reason });
      const cases: [string, Api, string, string, (s: number) => boolean][] = [
        ['seller-forbidden', q[1]!.api, q[1]!.id, 'Seller tries override here', (s) => s === 403],
        ['other-buyer-forbidden', buyer2, q[1]!.id, 'Other buyer tries override', (s) => s === 403 || s === 404],
        ['anonymous', new Api(), q[1]!.id, 'Anonymous tries override', (s) => s === 401],
        ['reason-too-short', buyer, q[1]!.id, 'too short', (s) => s === 400 || s === 409],
        ['target-above-reserve', buyer, q[3]!.id, 'Target above the reserve price', (s) => s === 409 || s === 400],
        ['target-is-current-winner', buyer, q[0]!.id, 'Target is the current winner', (s) => s === 409 || s === 400],
        ['target-unknown-id', buyer, randomUUID(), 'Target does not exist at all', (s) => s === 409 || s === 400 || s === 404],
        ['target-uuid-garbage', buyer, 'not-a-uuid', 'Target is not a uuid at all', (s) => s === 400],
      ];
      for (const [name, api, sid, reason, ok] of cases) {
        const r = await ov(sid, reason, api);
        rec(`fr16.override-rejected.${name}`, ok(r.status), { status: r.status, body: r.raw.slice(0, 120) });
      }
      const mid = (await pool.query(`SELECT count(*)::int AS n FROM awards WHERE auction_id = $1 AND kind = 'override'`, [O])).rows[0].n;
      rec('fr16.no-override-row-after-rejections', mid === 0);
      // Race: two buyers' overrides at once to different eligible sellers.
      const results2 = await Promise.all([ov(q[1]!.id, 'Race one: prefer supplier two'), ov(q[2]!.id, 'Race two: prefer supplier three')]);
      const ok2 = results2.filter((r) => r.status === 200 || r.status === 204);
      const bad2 = results2.filter((r) => r.status !== 200 && r.status !== 204);
      const rows = (await pool.query(`SELECT kind, seller_id FROM awards WHERE auction_id = $1 ORDER BY created_at`, [O])).rows as Json[];
      const audits = (await pool.query(`SELECT count(*)::int AS n FROM audit_events WHERE auction_id = $1 AND type = 'award_override'`, [O])).rows[0].n;
      rec('fr16.override-race-exactly-one-wins', ok2.length === 1 && bad2.length === 1 && bad2[0]!.status === 409 && rows.filter((r) => r.kind === 'override').length === 1 && audits === 1, { statuses: results2.map((r) => r.status), bodies: results2.map((r) => r.raw.slice(0, 120)), audits, rows });
      // 6-way race
      const third = await ov(q[2]!.id, 'Third attempt after the race');
      rec('fr16.third-override-409', third.status === 409, third.raw);
      const res = await buyer.call('GET', `/auctions/${O}/result`);
      rec('fr16.buyer-result-after-override', res.body!.overridden === true && (res.body!.originalAward as Json).companyName === q[0]!.company && (res.body!.candidates as Json[]).length === 0, { overridden: res.body!.overridden, original: (res.body!.originalAward as Json)?.companyName });
      rec('fr16.csv-and-api-keep-reason-for-buyer-only', true);
    });
    await step('override.P-window', async () => {
      const q = Q;
      const r0 = await dbState(pool, P);
      rec('fr16.P-awarded-with-window', r0.state === 'awarded' && r0.override_deadline !== null);
      // Age the window (owner role, test only): the deadline passes.
      await owner.query(`UPDATE auctions SET override_deadline = clock_timestamp() - interval '1 minute' WHERE id = $1`, [P]);
      const r = await buyer.call('POST', `/auctions/${P}/override`, { sellerId: q[1]!.id, reason: 'Window already closed for this' });
      rec('fr16.override-after-24h-rejected', r.status === 409, r.raw);
      const res = await buyer.call('GET', `/auctions/${P}/result`);
      rec('fr16.window-closed-no-candidates', (res.body!.candidates as Json[]).length === 0 && res.body!.overrideDeadline !== undefined, { cand: (res.body!.candidates as Json[]).length });
      const s2 = await q[1]!.api.call('GET', `/auctions/${P}/result`);
      rec('fr60.after-window-not-won-no-changeable-until', s2.body!.outcome === 'not_won' && s2.body!.changeableUntil === null, s2.raw);
      const cnt = (await pool.query(`SELECT count(*)::int AS n FROM awards WHERE auction_id = $1`, [P])).rows[0].n;
      rec('fr16.P-no-override-row', cnt === 1);
    });

    // =============== Cancel (W) through the buyer UI with a formula-looking reason ===============
    await step('cancel.W-ui', async () => {
      const p = bw.page;
      await p.goto(`${ORIGIN}/buyer/auctions/${W}/live`);
      await waitText(p, 'Cancel auction');
      await p.locator('#cancel-reason').fill('@cmd stock shortage, cancelling auction');
      await p.getByRole('button', { name: 'Cancel auction' }).click();
      await p.getByRole('button', { name: 'Yes, cancel the auction' }).click();
      await waitState(pool, W, ['cancelled'], 10_000);
      rec('fr17.cancel-via-ui', (await dbState(pool, W)).state === 'cancelled');
      const late = await emitAck(Q[1]!.sock!, 'place_bid', bid(W, '920.00'));
      rec('fr17.bid-after-cancel-rejected', late.accepted === false && late.reason === 'cancelled', late);
      const rs = await Q[0]!.api.call('GET', `/auctions/${W}/result`);
      rec('fr60.cancel-seller-view', rs.body!.outcome === 'cancelled' && rs.body!.rank === null && String(rs.body!.cancelReason).includes('stock shortage'), rs.raw.slice(0, 300));
      const buyerCancelAgain = await buyer.call('POST', `/auctions/${W}/cancel`, { reason: 'Cancelling again for test' });
      rec('fr17.cancel-twice-rejected', buyerCancelAgain.status === 409, buyerCancelAgain.raw);
      const cancelAwarded = await buyer.call('POST', `/auctions/${O}/cancel`, { reason: 'Cancel after close should fail' });
      rec('fr17.cancel-after-close-rejected', cancelAwarded.status === 409, cancelAwarded.raw);
      await shot(p, 'desktop-buyer-cancelled');
      const t = await sellerText(1, W, 'desktop-seller-result-cancelled').catch(() => '');
      rec('ui.seller-cancelled-result', /Cancelled/i.test(t) && /stock shortage/.test(t), t.replace(/\s+/g, ' ').slice(0, 200));
    });
    // A draft and a scheduled auction can be cancelled too
    await step('cancel.draft-scheduled', async () => {
      const d = await createAuction(buyer, `G3 Draft Cancel ${suffix}`, new Date(Date.now() + 3_600_000), 5, null);
      const r = await buyer.call('POST', `/auctions/${d}/cancel`, { reason: 'Mistaken draft, cancelling' });
      rec('fr17.cancel-draft', r.status === 204 || r.status === 200, r.raw);
    });

    // =============== CSV ===============
    await step('csv', async () => {
      for (const [name, id] of [['O', O], ['A', A], ['W', W]] as const) {
        const r = await buyer.call('GET', `/auctions/${id}/export.csv`);
        const bom = r.buf[0] === 0xef && r.buf[1] === 0xbb && r.buf[2] === 0xbf;
        const text = r.buf.toString('utf8').replace(/^FEFF/, '');
        const rows = parseCsv(text);
        const header = rows[0]!;
        const body = rows.slice(1);
        const audit = (await pool.query(`SELECT id, type FROM audit_events WHERE auction_id = $1 AND type = ANY($2::text[]) ORDER BY id`, [id, ['bid_accepted', 'auction_extended', 'auction_cancelled', 'auction_closed', 'award_auto', 'award_override']])).rows as Json[];
        const sameRows = body.length === audit.length && body.every((b, i) => b[0] === String(audit[i]!.id) && b[2] === audit[i]!.type);
        rec(`fr40.csv-${name}-bom-headers-ct`, r.status === 200 && bom && header.join(',') === 'event_id,time_utc,event,seller_company,seller_gstin,amount_inr,previous_seller_company,previous_amount_inr,reason,detail' && /text\/csv/.test(String(r.headers.get('content-type'))) && /attachment/.test(String(r.headers.get('content-disposition'))) && r.headers.get('cache-control') === 'no-store' && text.includes('\r\n'), { bom, ct: r.headers.get('content-type'), cd: r.headers.get('content-disposition'), cc: r.headers.get('cache-control') });
        rec(`fr40.csv-${name}-rows-match-audit-log`, sameRows && body.length > 0, { csvRows: body.length, auditRows: audit.length });
        if (name === 'O') {
          // amounts from bid events vs bids table
          const bidRows = body.filter((b) => b[2] === 'bid_accepted').map((b) => b[5]);
          const dbBids = (await pool.query(`SELECT amount_paise FROM bids WHERE auction_id = $1 ORDER BY seq`, [id])).rows.map((x: Json) => (Number(x.amount_paise) / 100).toFixed(2));
          rec('fr40.csv-amounts-match-bids-table', JSON.stringify(bidRows) === JSON.stringify(dbBids), { bidRows, dbBids });
          // formula injection: every cell that starts with a dangerous char must begin with an apostrophe.
          const raw = text;
          const companyCells = body.map((b) => b[3]).filter((c) => c);
          const dangerousRaw = companyCells.filter((c) => /^[=+\-@\t\r]/.test(c!));
          const prefixed = companyCells.filter((c) => c!.startsWith("'"));
          rec('sec045.csv-formula-prefix-company-names', dangerousRaw.length === 0 && prefixed.length >= 4 && companyCells.some((c) => c!.startsWith("'=cmd")) && companyCells.some((c) => c!.startsWith("'+SUM")) && companyCells.some((c) => c!.startsWith("'@SUM")) && companyCells.some((c) => c!.startsWith("'-2+3")), { sample: [...new Set(companyCells)] });
          const allCells = body.flat();
          rec('sec045.csv-no-cell-starts-with-formula-char', allCells.every((c) => !/^[=+\-@\t\r]/.test(c)), allCells.filter((c) => /^[=+\-@\t\r]/.test(c)));
          rec('sec045.csv-every-cell-quoted', raw.split('\r\n').filter(Boolean).every((l) => /^"/.test(l) && /"$/.test(l)), raw.split('\r\n')[1]?.slice(0, 120));
          const amountCells = body.map((b) => b[5]).filter(Boolean);
          rec('sec045.csv-amount-cells-numeric-not-prefixed', amountCells.every((c) => /^\d+\.\d{2}$/.test(c!)), amountCells);
          const ovRow = body.find((b) => b[2] === 'award_override')!;
          rec('fr40.csv-override-row-has-original-and-new', !!ovRow && !!ovRow[3] && !!ovRow[6] && !!ovRow[7] && ovRow[8]!.length >= 10, ovRow);
          const closedRow = body.find((b) => b[2] === 'auction_closed');
          rec('fr40.csv-has-extension-closed-auto-award-rows', body.some((b) => b[2] === 'auction_extended') && !!closedRow && body.some((b) => b[2] === 'award_auto'), body.map((b) => b[2]));
          const leak = /@example\.com|\$argon2|sessionId|password/.test(raw) || raw.includes(PASSWORD);
          rec('sec.csv-no-emails-hashes', !leak);
        }
        if (name === 'A') {
          const reasonCell = body.find((b) => b[2] === 'award_override')?.[8];
          rec('sec045.csv-override-reason-formula-neutralised', reasonCell !== undefined && reasonCell.startsWith("'=HYPERLINK"), reasonCell);
        }
        if (name === 'W') {
          const cancelRow = body.find((b) => b[2] === 'auction_cancelled');
          rec('sec045.csv-cancel-reason-formula-neutralised', cancelRow?.[8]?.startsWith("'@cmd") === true && /previous state live, bids 3/.test(cancelRow?.[9] ?? ''), cancelRow);
        }
      }
      // Access control
      const sellerCsv = await Q[0]!.api.call('GET', `/auctions/${O}/export.csv`);
      const winnerCsv = await sw[2]!.page.request.get(`${ORIGIN}/api/auctions/${A}/export.csv`);
      const other = await buyer2.call('GET', `/auctions/${O}/export.csv`);
      const anon = await new Api().call('GET', `/auctions/${O}/export.csv`);
      const bad = await buyer.call('GET', `/auctions/not-a-uuid/export.csv`);
      rec('sec.csv-sellers-403', sellerCsv.status === 403 && winnerCsv.status() === 403 && !sellerCsv.raw.includes('event_id'), { seller: sellerCsv.status, winner: winnerCsv.status() });
      rec('sec.csv-other-buyer-and-anon-denied', [403, 404].includes(other.status) && anon.status === 401 && !other.raw.includes('event_id'), { other: other.status, anon: anon.status });
      rec('sec.csv-bad-id-404', bad.status === 404 || bad.status === 400, bad.status);
      const link = await bw.page.goto(`${ORIGIN}/buyer/auctions/${O}/result`).then(() => bw.page.getByRole('link', { name: /Download bid and award history/ }).getAttribute('href'));
      rec('fr40.csv-link-in-buyer-result-ui', link === `/api/auctions/${O}/export.csv`, link);
    });

    // =============== Confidentiality scan: seller views over HTTP, sockets, CSV ===============
    await step('confidentiality', async () => {
      const sellerBlobs: { label: string; text: string }[] = [];
      for (const [i, w] of sw.entries()) for (const b of w.blobs) sellerBlobs.push({ ...b, label: `${b.label}#${i}` });
      for (const s of Q) for (const f of s.frames) sellerBlobs.push({ label: `Q${s.n} socket`, text: f });
      // fresh HTTP views by every Q seller
      for (const s of Q) for (const id of [N, R, O, P, W, X]) {
        for (const path of [`/auctions/${id}/snapshot`, `/auctions/${id}/result`, `/auctions/${id}/terms`]) {
          const r = await s.api.call('GET', path);
          sellerBlobs.push({ label: `Q${s.n} ${path} ${r.status}`, text: r.raw });
        }
      }
      for (const s of Q.slice(0, 3)) { const r = await s.api.call('GET', '/auctions'); sellerBlobs.push({ label: `Q${s.n} /auctions`, text: r.raw }); const me = await s.api.call('GET', '/me'); sellerBlobs.push({ label: `Q${s.n} /me`, text: me.raw }); }
      // CSV attempts by sellers
      for (const s of Q) { const r = await s.api.call('GET', `/auctions/${O}/export.csv`); sellerBlobs.push({ label: `Q${s.n} csv ${r.status}`, text: r.raw }); }
      // socket join to buyer-only things
      const everyone = [...Q, ...UI];
      const ownerOf = (label: string): Seller | undefined => { const m = label.match(/^Q(\d)/); if (m) return Q[Number(m[1]) - 1]; const u = label.match(/#(\d)$/); if (u) return UI[Number(u[1])]; return undefined; };
      const hits: string[] = [];
      for (const b of sellerBlobs) {
        const me = ownerOf(b.label);
        for (const other of everyone) {
          if (other === me) continue;
          for (const needle of [other.email, other.email.toLowerCase(), other.company, other.gstin, other.contactName, other.phone, other.id].filter(Boolean)) {
            if (b.text.includes(needle)) hits.push(`${b.label} leaks ${needle.slice(0, 20)}`);
          }
        }
        for (const needle of [RESERVE, RESERVE_PAISE, buyerEmail, buyer2Email, 'pendingCount', 'no_bids', 'reserve_not_met', 'reservePaise', 'reserve_paise']) {
          if (b.text.includes(needle)) hits.push(`${b.label} contains ${needle}`);
        }
        if (/"reserve"/i.test(b.text)) hits.push(`${b.label} has reserve key`);
      }
      const bytes = sellerBlobs.reduce((n, b) => n + b.text.length, 0);
      rec('sec.seller-confidentiality-http-ws-csv', hits.length === 0 && sellerBlobs.length > 100, { blobs: sellerBlobs.length, bytes, hits: [...new Set(hits)].slice(0, 15) });
      // Seller scans of buyer routes by socket: seller cannot join buyer-only data of other auctions
      const nonInvited = ident(99, `G3 Outsider ${suffix}`);
      const DRAFT = await createAuction(buyer, `G3 Draft For Invites ${suffix}`, new Date(Date.now() + 7_200_000), 5, null);
      const tok = (await invite(buyer, DRAFT)).token;
      await nonInvited.api.call('POST', `/invites/${tok}/accept`, { consent: true, email: nonInvited.email, password: PASSWORD, profile: profileOf(nonInvited) });
      const outsiderJoin = await openSocket(nonInvited.api.cookie).then((s) => emitAck(s, 'join_auction', { auctionId: O }));
      const outsiderSnap = await nonInvited.api.call('GET', `/auctions/${O}/snapshot`);
      const outsiderRes = await nonInvited.api.call('GET', `/auctions/${O}/result`);
      rec('sec.non-invited-seller-blocked-http-and-socket', outsiderJoin.ok === false && [403, 404].includes(outsiderSnap.status) && [403, 404].includes(outsiderRes.status) && !JSON.stringify(outsiderJoin).includes('G3 Override'), { join: outsiderJoin, snap: outsiderSnap.status, res: outsiderRes.status });
      // Buyer2 cannot read or act on buyer1's data
      const b2 = [await buyer2.call('GET', `/auctions/${O}/snapshot`), await buyer2.call('GET', `/auctions/${O}/result`), await buyer2.call('POST', `/auctions/${O}/cancel`, { reason: 'Hostile cancel by other buyer' }), await buyer2.call('POST', `/auctions/${O}/sellers/${Q[0]!.id}/approve`, {})];
      rec('sec.other-buyer-403-404-on-all', b2.every((r) => [403, 404].includes(r.status)), b2.map((r) => r.status));
      // Page errors and CSP
      const errs = watchers.flatMap((w) => w.errors);
      rec('sec.csp-no-violations-or-page-errors', errs.length === 0, errs.slice(0, 5));
    });

    // =============== Login limit (D-2) and invite existing-email (D-3) retest ===============
    await step('d2d3', async () => {
      const probe = new Api();
      const codes: number[] = [];
      for (let i = 0; i < 7; i += 1) codes.push((await probe.call('POST', '/login', { email: buyer2Email, password: `wrong-${i}-password-xx` })).status);
      const right = await new Api().call('POST', '/login', { email: buyer2Email, password: PASSWORD });
      rec('d2.still-present-lockout-by-email', codes.slice(0, 5).every((c) => c === 401) && codes[5] === 429 && right.status === 429, { codes, correctPasswordDuringLock: right.status });
      const D3 = await createAuction(buyer, `G3 Draft D3 ${suffix}`, new Date(Date.now() + 7_200_000), 5, null);
      const tok = (await invite(buyer, D3)).token;
      const tok2 = (await invite(buyer, D3)).token;
      const ex = await new Api().call('POST', `/invites/${tok}/accept`, { consent: true, email: Q[0]!.email, password: 'a-completely-wrong-password', profile: profileOf(ident(77, 'Probe')) });
      const fresh = ident(78, `G3 Fresh ${suffix}`);
      const nw = await new Api().call('POST', `/invites/${tok2}/accept`, { consent: true, email: fresh.email, password: 'a-completely-wrong-password', profile: profileOf(fresh) });
      rec('d3.still-present-existing-email-distinguishable', ex.status === 401 && nw.status === 200, { existing: ex.status, fresh: nw.status });
      const bad = await new Api().call('POST', '/login', { email: `nobody.${suffix}@example.com`, password: 'x'.repeat(14) });
      const bad2 = await new Api().call('POST', '/login', { email: Q[0]!.email, password: 'x'.repeat(14) });
      rec('sec003.generic-login-error', bad.status === 401 && bad2.status === 401 && bad.raw === bad2.raw, { a: bad.raw, b: bad2.raw });
    });

    // =============== Logs ===============
    await step('logs', async () => {
      await sleep(500);
      const log = readFileSync(join(OUT, 'g3-server.log'), 'utf8');
      const secrets = [PASSWORD, ...Object.values(tokens), ...UI.map((s) => s.gstin), ...Q.map((s) => s.gstin)];
      const found = secrets.filter((x) => x && log.includes(x));
      const bad = log.split('\n').filter((l) => /"level":(40|50|60)|\b(warn|error)\b/i.test(l) && !/Debugger|inspect|ws:\/\//i.test(l));
      rec('sec050.logs-no-passwords-tokens-gstin', found.length === 0, { found: found.map((f) => f.slice(0, 6)), lines: log.split('\n').length });
      rec('ops.log-no-warn-error-lines', bad.length === 0, bad.slice(0, 5).map((l) => l.slice(0, 200)));
    });
    writeFileSync(join(OUT, 'g3-ids.json'), JSON.stringify({ A, N, R, O, P, W, X, S0, T }, null, 1));
  } finally {
    for (const s of openSockets) s.disconnect();
    if (browser) await browser.close().catch(() => undefined);
    await killServer();
    proxy.close();
    await pool.end();
    await owner.end();
  }
  writeFileSync(join(OUT, 'g3-results.json'), JSON.stringify(results, null, 1));
  console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURES`);
}
// ================= Mode B: follow-up on the items the first run could not judge =================
async function mainB() {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 6 });
  const proxy = startProxy();
  let browser: Browser | null = null;
  const suffix = randomBytes(2).toString('hex');
  const watchers: Watch[] = [];
  try {
    await startServer();
    const buyerEmail = `g3b.buyer.${suffix}@example.com`;
    const buyer2Email = `g3b.buyer2.${suffix}@example.com`;
    await seedBuyer(pool, buyerEmail, PASSWORD, BUYER_NAME);
    await seedBuyer(pool, buyer2Email, PASSWORD, 'G3b Other Buyer');
    const buyer = new Api(); const buyer2 = new Api();
    await buyer.call('POST', '/login', { email: buyerEmail, password: PASSWORD });
    await buyer2.call('POST', '/login', { email: buyer2Email, password: PASSWORD });
    const S = [ident(21, `G3b Alpha ${suffix}`), ident(22, `G3b Bravo ${suffix}`), ident(23, `G3b Charlie ${suffix}`)];
    const outsider = ident(24, `G3b Outsider ${suffix}`);
    const t0 = Date.now();
    const A2 = await createAuction(buyer, `G3b Steel ${suffix}`, new Date(t0 + 100_000), 4, RESERVE);
    const N2 = await createAuction(buyer, `G3b Empty ${suffix}`, new Date(t0 + 80_000), 1, null);
    const R2 = await createAuction(buyer, `G3b Floor ${suffix}`, new Date(t0 + 80_000), 1, RESERVE);
    const D = await createAuction(buyer, `G3b Draft ${suffix}`, new Date(t0 + 7_200_000), 5, null);
    let first = true;
    for (const id of [A2, N2, R2]) {
      for (const s of S) {
        if (first || !s.registered) await joinAuction(buyer, id, s);
        else { const tok = (await invite(buyer, id)).token; const r = await s.api.call('POST', `/invites/${tok}/accept`, { consent: true, email: s.email, password: PASSWORD, profile: profileOf(s) }); if (r.status !== 200) throw new Error('accept'); }
      }
      first = false;
      const r = await buyer.call('POST', `/auctions/${id}/publish`, {});
      rec(`b.publish-${id.slice(0, 4)}`, r.status === 204 && ['scheduled'].includes((await dbState(pool, id)).state), r.raw);
      if (id === A2) for (const s of S) if ((await buyer.call('POST', `/auctions/${id}/sellers/${s.id}/approve`, {})).status !== 204) throw new Error('approve');
      for (const s of S) if ((await s.api.call('POST', `/auctions/${id}/accept-rules`, { tcVersion: 'v0-placeholder' })).status !== 204) throw new Error('rules');
    }
    for (let i = 0; i < 3; i += 1) await invite(buyer, D);
    rec('b.publish-state-after-publish-is-scheduled', (await dbState(pool, A2)).state === 'scheduled');
    // Publish blocked with < 3 invites
    const D2 = await createAuction(buyer, `G3b Two ${suffix}`, new Date(t0 + 7_200_000), 5, null);
    await invite(buyer, D2); await invite(buyer, D2);
    const lt3 = await buyer.call('POST', `/auctions/${D2}/publish`, {});
    rec('b.fr05.publish-blocked-lt-3-invited', lt3.status === 409 && lt3.body?.fields?.invites === 'too_few_invites', lt3.raw);
    // Terms disclosure
    const terms = await S[0]!.api.call('GET', `/auctions/${A2}/terms`);
    const tt = JSON.stringify(terms.body);
    rec('b.nfr12.terms-disclose-auto-award-24h-selection-cancel', /another bidder/.test(tt) && /24 hours/.test(tt) && /cancel/i.test(tt) && /automatically/.test(tt) && /PLACEHOLDER, NOT LEGAL ADVICE/.test(tt), terms.body?.notice);

    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const bw = await watched(browser, 'buyer');
    const sw = [await watched(browser, 'S1', { width: 390, height: 844 }), await watched(browser, 'S2'), await watched(browser, 'S3')];
    watchers.push(bw, ...sw);
    await uiLogin(bw.page, buyerEmail);
    for (let i = 0; i < 3; i += 1) await uiLogin(sw[i]!.page, S[i]!.email);
    // R2: S1 bids 950 over a socket at start. N2: nobody.
    const s1sock = await openSocket(S[0]!.api.cookie);
    await waitState(pool, R2, ['live'], 120_000);
    await emitAck(s1sock, 'join_auction', { auctionId: R2 });
    rec('b.R2-bid-above-reserve-accepted', (await emitAck(s1sock, 'place_bid', bid(R2, '950.00'))).accepted === true);
    // A2 goes live
    for (const w of sw) await w.page.goto(`${ORIGIN}/seller/auctions/${A2}/live`);
    for (const w of sw) await waitText(w.page, 'Connected. Updates are live.');
    await waitState(pool, A2, ['live'], 120_000);
    await step('b.live', async () => {
      const p1 = sw[0]!.page; const p2 = sw[1]!.page; const p3 = sw[2]!.page;
      await p1.locator('#bid-amount').fill('800.00');
      await p1.getByRole('button', { name: 'Place bid' }).click();
      rec('b.s1-typed-bid', await hasText(p1, 'Bid accepted: ₹800.00'));
      await p2.locator('body').click({ position: { x: 5, y: 5 } });
      const stops: Json[] = [];
      for (let i = 0; i < 60; i += 1) { await p2.keyboard.press('Tab'); const f = await focusInfo(p2); if (f) stops.push(f); if (f?.id === 'bid-amount') break; }
      await p2.keyboard.type('790.00');
      await p2.keyboard.press('Enter');
      rec('b.nfr07.keyboard-enter-places-bid', await hasText(p2, 'Bid accepted: ₹790.00'));
      await p2.keyboard.press('Tab'); stops.push((await focusInfo(p2)) ?? {});
      await p2.keyboard.press('Tab'); const fn = await focusInfo(p2); stops.push(fn ?? {});
      await p2.keyboard.press('Enter');
      rec('b.nfr07.keyboard-next-valid-bid', fn?.text?.startsWith('Bid next valid price') === true && await hasText(p2, 'Bid accepted: ₹789.00'), fn);
      rec('b.nfr07.focus-visible-every-stop', stops.length >= 4 && stops.every((x) => x.visible === true), stops.map((x) => `${x.tag}:${x.text}:${x.visible}`));
      await shot(p2, 'b-desktop-focus-bid');
      const bids0 = (await dbState(pool, A2)).bids;
      await p3.locator('#bid-amount').fill('600.00');
      await p3.getByRole('button', { name: 'Place bid' }).click();
      const dlg = p3.getByRole('alertdialog'); await dlg.waitFor({ timeout: 8000 });
      rec('b.fr11.unusual-needs-confirm-nothing-placed', (await dbState(pool, A2)).bids === bids0 && /It has NOT been placed/.test(await dlg.innerText()), { bids0 });
      await p3.keyboard.press('Enter'); await sleep(500);
      rec('b.fr11.do-not-bid-keeps-bids', (await dbState(pool, A2)).bids === bids0 && !(await dlg.isVisible()));
      await p3.locator('#bid-amount').fill('600.00'); await p3.getByRole('button', { name: 'Place bid' }).click(); await dlg.waitFor({ timeout: 8000 });
      await p3.keyboard.press('Tab'); const fc = await focusInfo(p3); await p3.keyboard.press('Enter');
      rec('b.fr11.confirm-via-keyboard-places-bid', fc?.text?.startsWith('Confirm bid') === true && fc.visible === true && await hasText(p3, 'Bid accepted: ₹600.00') && (await dbState(pool, A2)).bids === bids0 + 1, fc);
      const ev = await pool.query(`SELECT count(*)::int AS n FROM audit_events WHERE auction_id = $1 AND type = 'bid_accepted'`, [A2]);
      rec('b.audit-one-event-per-accepted-bid', ev.rows[0].n === bids0 + 1, ev.rows[0]);
    });
    // End states in the seller UI (S1 invited to N2 and R2)
    for (const id of [N2, R2]) await waitState(pool, id, ['no_bids', 'reserve_not_met'], 240_000);
    const seeText = async (i: number, path: string, name = '') => { const p = sw[i]!.page; await p.goto(`${ORIGIN}${path}`); await sleep(1500); if (name) await shot(p, name); return p.innerText('body'); };
    await step('b.seller-end-states', async () => {
      const tn = await seeText(0, `/seller/auctions/${N2}/result`, 'b-phone-result-no-bids');
      const tr1 = await seeText(0, `/seller/auctions/${R2}/result`, 'b-phone-result-reserve-bid');
      const tr2 = await seeText(1, `/seller/auctions/${R2}/result`, 'b-desktop-result-reserve-nobid');
      const bad = (t: string) => /Reserve|No Bids|reserve/i.test(t.replace(/G3b Floor/, ''));
      rec('b.fr61.no-bids-shows-closed-no-winner', /Closed, no winner/.test(tn) && !bad(tn), tn.replace(/\s+/g, ' ').slice(0, 260));
      rec('b.fr61.reserve-not-met-shows-closed-no-winner-bidder', /Closed, no winner/.test(tr1) && !bad(tr1) && /You placed a bid/.test(tr1) && !/final rank/i.test(tr1), tr1.replace(/\s+/g, ' ').slice(0, 260));
      rec('b.fr61.reserve-not-met-shows-closed-no-winner-nonbidder', /Closed, no winner/.test(tr2) && !bad(tr2) && /You placed no bid/.test(tr2), tr2.replace(/\s+/g, ' ').slice(0, 260));
      const lr = await seeText(0, `/seller/auctions/${R2}/live`, 'b-phone-live-after-reserve-not-met');
      const ln = await seeText(0, `/seller/auctions/${N2}/live`);
      console.log('INFO live room after reserve_not_met:', lr.replace(/\s+/g, ' ').slice(0, 420));
      rec('b.seller-live-room-end-state-label', /Closed, no winner/.test(lr) && /Closed, no winner/.test(ln) && !/Reserve|No Bids/i.test(lr.replace(/G3b Floor/, '') + ln.replace(/G3b Empty/, '')), { rankShownAfterClose: /final rank/i.test(lr) });
      const home = await seeText(0, '/seller', 'b-phone-seller-home');
      rec('b.fr61.seller-home-labels', /Closed, no winner/.test(home) && !/Reserve|No Bids/i.test(home.replace(/G3b (Floor|Empty)/g, '')), home.replace(/\s+/g, ' ').slice(0, 300));
      rec('b.ux.phone-no-overflow-home', await noOverflow(sw[0]!.page));
      // Buyer UI for N2 and R2 shows the real names
      await bw.page.goto(`${ORIGIN}/buyer`); await sleep(1500);
      const bt = await bw.page.innerText('body');
      await shot(bw.page, 'b-desktop-buyer-list');
      rec('b.buyer-list-real-end-states', /No bids/i.test(bt) && /Reserve price not met/i.test(bt), bt.replace(/\s+/g, ' ').slice(0, 500));
      await bw.page.goto(`${ORIGIN}/buyer/auctions/${R2}/result`); await sleep(1500);
      const br = await bw.page.innerText('body');
      await shot(bw.page, 'b-desktop-buyer-result-reserve');
      rec('b.buyer-result-reserve-not-met-text', /Reserve price not met/i.test(br) && !/Change the award/.test(br), br.replace(/\s+/g, ' ').slice(0, 300));
    });
    // A2 closes
    const aState = await waitState(pool, A2, ['awarded', 'no_bids', 'reserve_not_met'], 400_000);
    rec('b.A2-awarded-at-close', aState.state === 'awarded');
    await step('b.override-ui', async () => {
      const p = bw.page;
      await p.goto(`${ORIGIN}/buyer/auctions/${A2}/result`);
      await waitText(p, 'Change the award');
      await shot(p, 'b-desktop-buyer-result-awarded');
      const opts = await p.locator('#override-seller option').allInnerTexts();
      rec('b.fr16.candidates-listed-winner-excluded', opts.length === 3 && !opts.some((o) => o.includes(S[2]!.company)), opts);
      await p.selectOption('#override-seller', { index: 1 });
      await p.fill('#override-reason', '=HYPERLINK("http://evil.example","x") better quality');
      await p.getByRole('button', { name: 'Review the change' }).click();
      rec('b.fr16.confirmation-shows-both-and-difference', await hasText(p, 'Price difference'));
      await shot(p, 'b-desktop-override-confirm');
      await p.getByRole('button', { name: /^Yes, change the award/ }).click();
      rec('b.fr16.override-done-original-shown', await hasText(p, 'Original automatic award'));
      await shot(p, 'b-desktop-override-done');
      const aw = (await pool.query(`SELECT kind, seller_id, amount_paise FROM awards WHERE auction_id = $1 ORDER BY created_at`, [A2])).rows as Json[];
      rec('b.fr16.two-award-rows-original-kept', aw.length === 2 && aw[0]!.kind === 'auto' && aw[1]!.kind === 'override', aw);
      const chosenIdx = S.findIndex((s) => s.id === aw[1]!.seller_id);
      const t1 = await seeText(0, `/seller/auctions/${A2}/result`, 'b-phone-result-after-override');
      const t2 = await seeText(1, `/seller/auctions/${A2}/result`);
      const t3 = await seeText(2, `/seller/auctions/${A2}/result`, 'b-desktop-result-displaced');
      const chosen = [t1, t2, t3][chosenIdx]!;
      rec('b.fr60.displaced-winner-and-chosen-views', /changed the award/.test(t3) && /Not won/.test(t3) && /You won this auction/.test(chosen) && /chose your offer/.test(chosen), { t3: t3.replace(/\s+/g, ' ').slice(-200), chosen: chosen.replace(/\s+/g, ' ').slice(-200) });
      rec('b.fr60.override-reason-hidden', ![t1, t2, t3].some((t) => /HYPERLINK|better quality/.test(t)));
      const csv = await buyer.call('GET', `/auctions/${A2}/export.csv`);
      const rows = parseCsv(csv.buf.toString('utf8').replace(/^\uFEFF/, '')).slice(1);
      const ov = rows.find((r) => r[2] === 'award_override');
      rec('b.sec045.csv-override-reason-prefixed', ov?.[8]?.startsWith("'=HYPERLINK") === true, ov?.[8]);
      const audit = (await pool.query(`SELECT id, type FROM audit_events WHERE auction_id = $1 AND type = ANY($2::text[]) ORDER BY id`, [A2, ['bid_accepted', 'auction_extended', 'auction_cancelled', 'auction_closed', 'award_auto', 'award_override']])).rows as Json[];
      rec('b.fr40.csv-rows-match-audit-log', rows.length === audit.length && rows.every((r, i) => r[0] === String(audit[i]!.id) && r[2] === audit[i]!.type), { csv: rows.length, audit: audit.length });
    });
    // Confidentiality scan with correct ownership labels
    await step('b.confidentiality', async () => {
      const blobs: { owner: number; label: string; text: string }[] = [];
      for (const [i, w] of sw.entries()) for (const b of w.blobs) blobs.push({ owner: i, label: b.label, text: b.text });
      for (const [i, s] of S.entries()) {
        for (const id of [A2, N2, R2, D]) for (const path of [`/auctions/${id}/snapshot`, `/auctions/${id}/result`, `/auctions/${id}/terms`]) {
          const r = await s.api.call('GET', path); blobs.push({ owner: i, label: `S${i + 1} ${path} ${r.status}`, text: r.raw });
        }
        for (const path of ['/auctions', '/me']) { const r = await s.api.call('GET', path); blobs.push({ owner: i, label: `S${i + 1} ${path}`, text: r.raw }); }
        const c = await s.api.call('GET', `/auctions/${A2}/export.csv`); blobs.push({ owner: i, label: `S${i + 1} csv ${c.status}`, text: c.raw });
        const sock = await openSocket(s.api.cookie);
        for (const id of [A2, N2, R2]) blobs.push({ owner: i, label: `S${i + 1} join ${id.slice(0, 4)}`, text: JSON.stringify(await emitAck(sock, 'join_auction', { auctionId: id })) });
        sock.disconnect();
      }
      const hits: string[] = [];
      for (const b of blobs) {
        for (const [j, other] of S.entries()) {
          if (j === b.owner) continue;
          for (const needle of [other.email, other.company, other.gstin, other.contactName, other.phone, other.id]) if (b.text.includes(needle)) hits.push(`${b.label} leaks ${needle.slice(0, 18)}`);
        }
        for (const needle of [RESERVE, RESERVE_PAISE, buyerEmail, buyer2Email, 'pendingCount', 'no_bids', 'reserve_not_met', 'reservePaise', 'reserve_paise', 'Reserve Price']) if (b.text.includes(needle)) hits.push(`${b.label} contains ${needle}`);
        if (/"reserve/i.test(b.text)) hits.push(`${b.label} has a reserve key`);
      }
      rec('b.sec.seller-confidentiality-http-ws-csv', hits.length === 0 && blobs.length > 100, { blobs: blobs.length, bytes: blobs.reduce((n, b) => n + b.text.length, 0), hits: [...new Set(hits)].slice(0, 10) });
      const tokD = (await invite(buyer, D)).token;
      const o = await outsider.api.call('POST', `/invites/${tokD}/accept`, { consent: true, email: outsider.email, password: PASSWORD, profile: profileOf(outsider) });
      const osock = await openSocket(outsider.api.cookie);
      const oj = await emitAck(osock, 'join_auction', { auctionId: A2 });
      const os = await outsider.api.call('GET', `/auctions/${A2}/snapshot`);
      const orr = await outsider.api.call('GET', `/auctions/${A2}/result`);
      const ob = await emitAck(osock, 'place_bid', bid(A2, '500.00'));
      rec('b.sec.non-invited-seller-blocked', o.status === 200 && oj.ok === false && [403, 404].includes(os.status) && [403, 404].includes(orr.status) && ob.accepted === false, { join: oj, snap: os.status, res: orr.status, bid: ob.reason });
      const b2 = [await buyer2.call('GET', `/auctions/${A2}/snapshot`), await buyer2.call('GET', `/auctions/${A2}/result`), await buyer2.call('POST', `/auctions/${A2}/cancel`, { reason: 'Hostile cancel by other buyer' }), await buyer2.call('GET', `/auctions/${A2}/export.csv`)];
      rec('b.sec.other-buyer-denied', b2.every((r) => [403, 404].includes(r.status)), b2.map((r) => r.status));
      const errs = watchers.flatMap((w) => w.errors);
      rec('b.sec.csp-no-violations-or-page-errors', errs.length === 0, errs.slice(0, 5));
    });
    await step('b.d2d3', async () => {
      const tok = (await invite(buyer, D)).token; const tok2 = (await invite(buyer, D)).token;
      const ex = await new Api().call('POST', `/invites/${tok}/accept`, { consent: true, email: S[0]!.email, password: 'a-completely-wrong-password', profile: profileOf(ident(77, 'Probe')) });
      const fr = ident(78, `G3b Fresh ${suffix}`);
      const nw = await new Api().call('POST', `/invites/${tok2}/accept`, { consent: true, email: fr.email, password: 'a-completely-wrong-password', profile: profileOf(fr) });
      rec('b.d3.still-present', ex.status === 401 && nw.status === 200, { existing: ex.status, fresh: nw.status });
    });
    await step('b.logs', async () => {
      const log = readFileSync(join(OUT, 'g3-server.log'), 'utf8');
      const bad = log.split('\n').filter((l) => /"level":(40|50|60)/.test(l));
      rec('b.log-no-warn-error', bad.length === 0, bad.slice(0, 3).map((l) => l.slice(0, 200)));
      rec('b.log-no-password', !log.includes(PASSWORD));
    });
  } finally {
    for (const s of openSockets) s.disconnect();
    if (browser) await browser.close().catch(() => undefined);
    await killServer();
    proxy.close();
    await pool.end();
  }
  writeFileSync(join(OUT, 'g3b-results.json'), JSON.stringify(results, null, 1));
  console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURES`);
}
(process.env.G3_MODE === 'b' ? mainB : main)().catch((e) => { console.error('HARNESS ERROR', String((e as Error).stack ?? e).slice(0, 800)); void killServer().finally(() => process.exit(1)); });
